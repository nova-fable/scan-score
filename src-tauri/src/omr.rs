//! OMR 识别管线：Audiveris 引擎解析、批处理调用、串行任务队列。

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use thiserror::Error;
use tauri::Emitter;

use crate::db::Db;
use crate::model::{Job, OmrDoneEvent, OmrProgressEvent, Score};
use crate::mxl;
use crate::vlm;

#[derive(Debug, Error)]
pub enum OmrError {
    #[error("未找到识别引擎 Audiveris，请在设置中指定安装路径")]
    EngineNotFound,
    #[error("识别输入文件不存在")]
    InputMissing,
    #[error("识别完成但未产出 MusicXML")]
    NoOutput,
    #[error("识别结果没有有效音符——这很可能是六线谱（TAB）谱。开源 OMR 无法识别六线谱，请改用 Guitar Pro (.gp/.gp5) 文件导入，或在设置中配置 AI 六线谱识别（实验性）")]
    TabNotRecognized,
    #[error("AI 六线谱识别失败：{0}")]
    AiTabFailed(String),
    #[error("图片分辨率太低（谱线间距不足），自动放大后仍无法识别。请使用 300DPI 扫描件或更高清的图片")]
    LowResolution,
    #[error("任务已取消")]
    Canceled,
    #[error("进程异常退出: {0}")]
    Process(String),
    #[error("io 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("数据库错误: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("mxl 处理错误: {0}")]
    Mxl(#[from] mxl::MxlError),
}

/// 解析出的引擎启动器信息
#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub launcher: PathBuf,
}

pub struct AppState {
    pub db: Arc<Db>,
    pub data_dir: PathBuf,
    pub resource_dir: Option<PathBuf>,
    pub app_handle: tauri::AppHandle,
    pub queue: Arc<OmrQueue>,
    pub midi: Arc<crate::midi::MidiListener>,
}

/// 取消句柄：flag 由回调置位，watcher 线程观察到后杀掉子进程
pub struct CancelState {
    flag: AtomicBool,
    pid: Mutex<Option<u32>>,
}

/// 进程管理（按平台）：终止/存活探测
mod proc {
    #[cfg(unix)]
    pub fn terminate(pid: u32) {
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }
    }

    #[cfg(windows)]
    pub fn terminate(pid: u32) {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .output();
    }

    #[cfg(unix)]
    pub fn alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    #[cfg(windows)]
    pub fn alive(pid: u32) -> bool {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(0x08000000)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
            .unwrap_or(true)
    }
}

impl CancelState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            flag: AtomicBool::new(false),
            pid: Mutex::new(None),
        })
    }
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        // 立即尝试杀进程（watcher 兜底）
        if let Some(pid) = *self.pid.lock().unwrap() {
            proc::terminate(pid);
        }
    }
    fn cancel_requested(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
    /// 子进程是否仍存活（kill(pid,0) 探测）
    fn is_alive(&self) -> bool {
        match *self.pid.lock().unwrap() {
            Some(pid) => proc::alive(pid),
            None => true,
        }
    }
}

// ---------------------------------------------------------------------------
// 引擎解析与批处理
// ---------------------------------------------------------------------------

/// 引擎解析优先级：设置覆盖 > 打包资源 > 环境变量 > /Applications 安装位置
pub fn resolve_engine(state: &AppState) -> Result<EngineConfig, OmrError> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(Some(custom)) = state.db.get_setting("engine_path") {
        if !custom.trim().is_empty() {
            candidates.push(PathBuf::from(custom.trim()));
        }
    }
    if let Some(res) = &state.resource_dir {
        // tauri 资源目录映射层级随打包方式略有差异，做三候选兜底
        for base in [
            res.join("engine"),
            res.join("resources/engine"),
            res.to_path_buf(),
        ] {
            candidates.push(base.join("Audiveris.app/Contents/MacOS/Audiveris"));
            candidates.push(base.join("bin/Audiveris"));
            // Windows 打包布局：engine/bin/Audiveris.exe（jpackage msi 提取产物）
            candidates.push(base.join("bin/Audiveris.exe"));
        }
    }
    if let Ok(env_path) = std::env::var("AUDIVERIS_CMD") {
        candidates.push(PathBuf::from(env_path));
    }
    if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from(
            "/Applications/Audiveris.app/Contents/MacOS/Audiveris",
        ));
    }
    if cfg!(windows) {
        // Audiveris Windows msi 安装位置（5.11 默认）＋ 环境变量
        for d in [
            "C:\\Program Files\\Audiveris\\bin\\Audiveris.exe",
            "C:\\Program Files (x86)\\Audiveris\\bin\\Audiveris.exe",
        ] {
            candidates.push(PathBuf::from(d));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(format!("{pf}\\Audiveris\\bin\\Audiveris.exe")));
        }
    }

    let launcher = candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or(OmrError::EngineNotFound)?;
    Ok(EngineConfig { launcher })
}

/// 组装 Audiveris 批处理命令参数（5.11 实测验证：位置参数即可）
pub fn build_args(inputs: &[PathBuf], out_dir: &Path, extra_args: &[String]) -> Vec<String> {
    let mut args = vec![
        "-batch".to_string(),
        "-export".to_string(),
        "-output".to_string(),
        out_dir.to_string_lossy().into_owned(),
    ];
    for extra in extra_args {
        args.push(extra.clone());
    }
    for input in inputs {
        args.push(input.to_string_lossy().into_owned());
    }
    args
}

/// 识别输入预处理：低分辨率图片自动放大（Audiveris 要求谱线间距 ≥ 约12px，300DPI 最优），
/// 超大图片等比缩小（Audiveris `LoadStep.maxPixelCount` 默认 2000 万像素，超过整页拒收）。
/// PDF 不在这里处理（渲染 DPI 由 `pdf_render_dpi` 经 `-constant` 下发）。
/// 放大/缩小失败时静默回退原图。
pub fn prepare_input(input: &Path, target_width: u32) -> PathBuf {
    const MIN_WIDTH: u32 = 1600;
    const DEFAULT_TARGET_WIDTH: u32 = 2400;
    let target_width = if target_width >= 1200 { target_width } else { DEFAULT_TARGET_WIDTH };
    let is_pdf = input
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase() == "pdf")
        .unwrap_or(false);
    if is_pdf {
        return input.to_path_buf();
    }
    let dims = image::image_dimensions(input);
    match dims {
        Ok((w, h)) if (w as u64) * (h as u64) > PIXEL_BUDGET => {
            // 超大图：等比缩到像素预算内，否则 LoadStep 直接判 invalid（Too large image）
            let pixels = (w as u64) * (h as u64);
            let scaled_w = ((w as f64) * (PIXEL_BUDGET as f64 / pixels as f64).sqrt())
                .floor()
                .max(1.0) as u32;
            if sips_resample(input, scaled_w, &input.with_extension("downscaled.png")) {
                log::info!(
                    "识别输入 {w}x{h}（{pixels} 像素）超过引擎 {PIXEL_BUDGET} 上限，已等比缩至宽 {scaled_w}px"
                );
                input.with_extension("downscaled.png")
            } else {
                log::warn!("图片缩小失败，用原图识别");
                input.to_path_buf()
            }
        }
        Ok((w, h)) if w < MIN_WIDTH && upscale_width(w, h, target_width) > w => {
            let width = upscale_width(w, h, target_width);
            let upscaled = input.with_extension("upscaled.png");
            if sips_resample(input, width, &upscaled) {
                log::info!("识别输入分辨率 {w}px 偏低，已放大至 {width}px");
                upscaled
            } else {
                log::warn!("图片放大失败，用原图识别");
                input.to_path_buf()
            }
        }
        _ => input.to_path_buf(),
    }
}

/// 放大目标宽度：不超过 `target`，且放大后像素不超过 `PIXEL_BUDGET`（长图如文件夹拼接结果，
/// 直接放大到目标宽会超上限被 Audiveris 整张拒收）。返回值不大于 `w` 表示不应放大。
pub fn upscale_width(w: u32, h: u32, target: u32) -> u32 {
    let cap = (PIXEL_BUDGET as f64 * w as f64 / h.max(1) as f64).sqrt().floor() as u32;
    target.min(cap)
}

/// sips 等比重采样到指定宽度（保持宽高比），成功返回 true
fn sips_resample(input: &Path, width: u32, out: &Path) -> bool {
    std::process::Command::new("sips")
        .arg("--resampleWidth")
        .arg(width.to_string())
        .arg(input)
        .arg("--out")
        .arg(out)
        .output()
        .map(|o| o.status.success() && out.exists())
        .unwrap_or(false)
}

/// Audiveris `LoadStep.maxPixelCount` 默认 20,000,000（超过整页拒收），
/// 留 2.5% 余量防 PDFBox 渲染尺寸取整越界。
pub const PIXEL_BUDGET: u64 = 19_500_000;

/// Audiveris 对 PDF 的默认渲染 DPI（`ImageLoading.pdfResolution` 常量，实测 5.11.0 = 300）
const DEFAULT_PDF_DPI: f64 = 300.0;

/// 由 PDF 页面尺寸（单位 pt）反算应下发给引擎的渲染 DPI。
///
/// 页面在默认 300DPI 下渲染不超像素预算时返回 None（保持引擎默认，不改变现有行为）；
/// 超预算时返回能放下的最高 DPI（≥1）。DPI 是全局常量，按最大页算，保证每页都过检。
/// 根因：超大画布 PDF（如 80×120cm 扫描件）在 300DPI 下渲染出上亿像素，
/// 每页都被 `Too large image` 拒收 → `Sheet removed` → 无产出。
pub fn pdf_render_dpi(sizes: &[(f64, f64)]) -> Option<u32> {
    let area = sizes.iter().map(|(w, h)| w * h).fold(0.0f64, f64::max);
    if area <= 0.0 {
        return None;
    }
    if area * (DEFAULT_PDF_DPI / 72.0).powi(2) <= PIXEL_BUDGET as f64 {
        return None;
    }
    let dpi = 72.0 * (PIXEL_BUDGET as f64 / area).sqrt();
    Some((dpi.floor().max(1.0)) as u32)
}

/// Audiveris 单页处理的步骤顺序（`StepMonitoring` 日志里的步骤名）。
/// 每完成一步引擎都会打印 `StepMonitoring 98 | STEP`，据此把进度细分到单页内部；
/// `PAGE` 是最后一步，之后只剩存盘。
const SHEET_STEPS: &[&str] = &[
    "LOAD",
    "BINARY",
    "SCALE",
    "GRID",
    "HEADERS",
    "STEM_SEEDS",
    "BEAMS",
    "LEDGERS",
    "HEADS",
    "STEMS",
    "REDUCTION",
    "CUE_BEAMS",
    "TEXTS",
    "MEASURES",
    "CHORDS",
    "CURVES",
    "SYMBOLS",
    "LINKS",
    "RHYTHMS",
    "PAGE",
];

/// 从引擎日志行解析 sheet 序号（1 起）。日志行带 `[<book>#<n>]` 前缀。
fn parse_sheet_number(line: &str) -> Option<usize> {
    let head = &line[..line.find(']')?];
    let digits = &head[head.rfind('#')? + 1..];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// 从 `StepMonitoring ... | STEP` 行解析步骤下标；非步骤行返回 None。
fn parse_sheet_step(line: &str) -> Option<usize> {
    let rest = line.split_once("StepMonitoring")?.1;
    let step = rest.rsplit('|').next()?.trim();
    SHEET_STEPS.iter().position(|s| *s == step)
}

/// 由「第几页 + 页内第几步」换算总进度：启动 5% → 最后一页 PAGE 90% → 导出 95% → 完成 100%。
///
/// `total_sheets == 0` 表示页数未知（平台拿不到 PDF 页数），按每页 15% 渐进、封顶 85%。
fn sheet_progress_percent(sheet: usize, step: usize, total_sheets: usize) -> i64 {
    let frac = (step + 1) as f64 / SHEET_STEPS.len() as f64;
    if total_sheets == 0 {
        return (5.0 + ((sheet.saturating_sub(1)) as f64 + frac) * 15.0).min(85.0) as i64;
    }
    let overall = ((sheet.saturating_sub(1)) as f64 + frac) / total_sheets as f64;
    (5.0 + overall.clamp(0.0, 1.0) * 85.0).round() as i64
}

/// 单次批处理执行：流式读取 stdout，回调进度；可取消（SIGTERM 子进程）。
/// 引擎输出全文写入 log_path（供 UI 查看），逐行 flush 便于识别中实时查看。
/// `total_sheets` 是预期页数（0 = 未知），用于把"第几页"换算成百分比。
/// 返回本次运行产出的 .mxl 文件列表（按 mtime ≥ 运行开始判定，兼容重跑覆盖同名文件的场景）。
pub fn run_batch(
    engine: &EngineConfig,
    inputs: &[PathBuf],
    out_dir: &Path,
    cancel: Arc<CancelState>,
    log_path: &Path,
    extra_args: &[String],
    total_sheets: usize,
    on_progress: impl Fn(i64, &str) + Send + 'static,
) -> Result<Vec<PathBuf>, OmrError> {
    for input in inputs {
        if !input.exists() {
            return Err(OmrError::InputMissing);
        }
    }
    let _ = std::fs::create_dir_all(out_dir);
    let run_started = std::time::SystemTime::now() - std::time::Duration::from_secs(2);
    let log_file = std::fs::File::create(log_path)?;
    // 逐行 flush：BufWriter 要等 run_batch 结束才落盘，识别中查看日志会一直看不到新内容
    let log_writer = std::io::LineWriter::new(log_file);
    let log_shared = Arc::new(Mutex::new(log_writer));

    // 引擎日志尾部环形缓冲（失败时附到错误信息里）
    let log_tail: Arc<Mutex<std::collections::VecDeque<String>>> =
        Arc::new(Mutex::new(std::collections::VecDeque::with_capacity(8)));
    let push_tail = |line: String, buf: &Arc<Mutex<std::collections::VecDeque<String>>>| {
        if let Ok(mut b) = buf.lock() {
            if b.len() == 8 {
                b.pop_front();
            }
            b.push_back(line);
        }
    };
    let tail_for_err = |buf: &Arc<Mutex<std::collections::VecDeque<String>>>| {
        buf.lock()
            .map(|b| b.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    };

    let mut child: Child = Command::new(&engine.launcher)
        .args(build_args(inputs, out_dir, extra_args))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| OmrError::Process(format!("启动失败: {e}")))?;

    *cancel.pid.lock().unwrap() = Some(child.id());

    // watcher: flag 置位后杀进程；进程自然退出后自行结束
    {
        let cancel_w = Arc::clone(&cancel);
        thread::spawn(move || {
            loop {
                if cancel_w.flag.load(Ordering::SeqCst) {
                    if let Some(pid) = *cancel_w.pid.lock().unwrap() {
                        proc::terminate(pid);
                    }
                    break;
                }
                if !cancel_w.is_alive() {
                    break;
                }
                thread::sleep(Duration::from_millis(150));
            }
        });
    }

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let log_out = Arc::clone(&log_shared);
    let log_err = Arc::clone(&log_shared);
    let tail_out = Arc::clone(&log_tail);
    let tail_err = Arc::clone(&log_tail);

    let out_reader = thread::spawn(move || {
        let mut last_progress = 0i64;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(mut w) = log_out.lock() {
                use std::io::Write;
                let _ = writeln!(w, "{line}");
            }
            push_tail(line.clone(), &tail_out);
            // 进度按「页序号 + 页内步骤」推进；导出 → 95，完成由任务层补 100。
            let pct = if line.contains("Exporting") || line.contains("Exported") {
                Some(95)
            } else {
                parse_sheet_number(&line)
                    .zip(parse_sheet_step(&line))
                    .map(|(sheet, step)| sheet_progress_percent(sheet, step, total_sheets))
            };
            if let Some(p) = pct {
                // 只增不减：跨页/取整时偶尔回退，夹住即可；只在步骤行上报，避免刷库
                last_progress = last_progress.max(p);
                on_progress(last_progress, &line);
            }
        }
    });

    // stderr 必须与 stdout 同时排空：否则引擎写满 stderr 管道缓冲后会阻塞在写操作上
    // （表现为识别永久停住），尤其在引擎打大段错误栈时。
    let err_reader = thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            log::warn!("[audiveris:err] {line}");
            if let Ok(mut w) = log_err.lock() {
                use std::io::Write;
                let _ = writeln!(w, "[stderr] {line}");
            }
            push_tail(line, &tail_err);
        }
    });

    let status = child.wait()?;
    let _ = out_reader.join();
    let _ = err_reader.join();

    if !status.success() {
        let tail = tail_for_err(&log_tail);
        if cancel.cancel_requested() {
            return Err(OmrError::Canceled);
        }
        // 分辨率不足的典型特征
        if tail.contains("resolution is too low") || tail.contains("too low interline") {
            return Err(OmrError::LowResolution);
        }
        return Err(OmrError::Process(format!(
            "Audiveris 退出码 {:?}\n引擎日志尾部:\n{tail}",
            status.code()
        )));
    }

    let produced: Vec<PathBuf> = snapshot_mxl(out_dir)
        .into_iter()
        .filter_map(|(p, m)| if m >= run_started { Some(p) } else { None })
        .collect();
    if produced.is_empty() {
        // 正常退出但没导出：常见于转写失败（如 Sheet ignored），日志里通常有原因
        let tail = tail_for_err(&log_tail);
        if tail.contains("resolution is too low") || tail.contains("too low interline") {
            return Err(OmrError::LowResolution);
        }
        if !tail.is_empty() {
            return Err(OmrError::Process(format!(
                "Audiveris 未能导出\n引擎日志尾部:\n{tail}"
            )));
        }
        return Err(OmrError::NoOutput);
    }
    Ok(produced)
}

/// 列出目录内的 .mxl 及其修改时间
fn snapshot_mxl(dir: &Path) -> Vec<(PathBuf, std::time::SystemTime)> {
    let mut set = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map(|e| e == "mxl").unwrap_or(false) {
                if let Ok(meta) = entry.metadata() {
                    if let Ok(mtime) = meta.modified() {
                        set.push((path, mtime));
                    }
                }
            }
        }
    }
    set
}

// ---------------------------------------------------------------------------
// 任务队列：串行 worker，DB 为唯一事实来源，Condvar 通知唤醒。
// ---------------------------------------------------------------------------

pub struct OmrQueue {
    signal: Mutex<()>,
    cond: Condvar,
    current_canceled: Mutex<Option<String>>,
}

impl OmrQueue {
    pub fn new() -> Self {
        Self {
            signal: Mutex::new(()),
            cond: Condvar::new(),
            current_canceled: Mutex::new(None),
        }
    }

    /// 唤醒 worker（有新任务入队）
    pub fn notify(&self) {
        self.cond.notify_all();
    }

    /// 请求取消当前任务（只对正在运行的任务有效）
    pub fn request_cancel(&self, job_id: &str) {
        let mut guard = self.current_canceled.lock().unwrap();
        *guard = Some(job_id.to_string());
    }

    fn is_cancel_requested(&self, job_id: &str) -> bool {
        let guard = self.current_canceled.lock().unwrap();
        guard.as_deref() == Some(job_id)
    }

    fn clear_cancel(&self, job_id: &str) {
        let mut guard = self.current_canceled.lock().unwrap();
        if guard.as_deref() == Some(job_id) {
            *guard = None;
        }
    }

    /// 启动常驻 worker 线程
    pub fn spawn_worker(self: Arc<Self>, state: Arc<AppState>) {
        thread::spawn(move || {
            loop {
                let guard = self.signal.lock().unwrap();
                let _ = self
                    .cond
                    .wait_timeout(guard, Duration::from_secs(15))
                    .unwrap();

                loop {
                    match run_next_job(&state) {
                        Ok(true) => continue, // 处理完一个，继续下一个
                        Ok(false) => break,   // 队列空
                        Err(e) => {
                            log::error!("识别任务执行失败: {e}");
                            break;
                        }
                    }
                }
            }
        });
    }
}

/// 取出并执行一个待处理任务；队列空返回 false
fn run_next_job(state: &Arc<AppState>) -> Result<bool, OmrError> {
    let Some(job) = state.db.next_queued_job()? else {
        return Ok(false);
    };
    state.queue.clear_cancel(&job.id);

    let Some(score) = state.db.get_score(&job.score_id)? else {
        state
            .db
            .update_job(&job.id, "failed", 0, Some("曲谱条目已不存在"))?;
        return Ok(true);
    };

    emit_progress(state, &job, "running", 5, Some("启动识别引擎"));
    state
        .db
        .update_job(&job.id, "running", 5, Some("启动识别引擎"))?;
    state
        .db
        .update_score_status(&score.id, "processing", None)?;

    let cancel = CancelState::new();
    let result = execute_job(state, &job, &score, Arc::clone(&cancel));

    match result {
        Ok(_mxl_path) => {
            emit_progress(state, &job, "done", 100, Some("识别完成"));
            state.db.update_job(&job.id, "done", 100, None)?;
            let updated = state.db.get_score(&score.id)?;
            emit_done(state, &job, true, updated, None);
        }
        Err(e) => {
            let msg = e.to_string();
            let (job_state, score_state) = if matches!(e, OmrError::Canceled) {
                ("canceled", "imported")
            } else {
                ("failed", "failed")
            };
            state.db.update_job(&job.id, job_state, 0, Some(&msg))?;
            state
                .db
                .update_score_status(&score.id, score_state, Some(&msg))?;
            let updated = state.db.get_score(&score.id)?;
            emit_done(state, &job, false, updated, Some(msg));
        }
    }
    Ok(true)
}

/// 执行单个识别任务：跑引擎 → 解包 mxl → 解析元数据 → 更新曲库
fn execute_job(
    state: &Arc<AppState>,
    job: &Job,
    score: &Score,
    cancel: Arc<CancelState>,
) -> Result<PathBuf, OmrError> {
    let engine = resolve_engine(state)?;
    let raw_input = PathBuf::from(score.original_path.as_ref().ok_or(OmrError::InputMissing)?);
    let out_dir = state.data_dir.join("scores").join(&score.id);
    let log_path = out_dir.join(format!("job-{}.log", job.id));

    // 六线谱图像判据：直接走 VLM（省去注定失败的 Audiveris 运行）
    let is_pdf = raw_input
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase() == "pdf")
        .unwrap_or(false);
    if !is_pdf && crate::tabdetect::looks_like_tab(&raw_input) {
        log::info!("图像检测为六线谱（TAB），直接走 AI 转录");
        return execute_tab_via_ai(state, job, score, &raw_input, &out_dir, &log_path);
    }

    // 识别参数（设置页可调）
    let upscale_width: u32 = state
        .db
        .get_setting("upscale_width")
        .ok()
        .flatten()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2400);
    let mut extra_args: Vec<String> = state
        .db
        .get_setting("audiveris_args")
        .ok()
        .flatten()
        .map(|v| v.split_whitespace().map(|s| s.to_string()).collect())
        .unwrap_or_default();

    // 超大画布 PDF：按页面尺寸下调渲染 DPI，避免300DPI 渲染超像素上限被整页拒收
    if is_pdf && !extra_args.iter().any(|a| a.contains("pdfResolution")) {
        let sizes = crate::pdf::page_sizes(&raw_input);
        if let Some(dpi) = pdf_render_dpi(&sizes) {
            log::info!(
                "PDF 页面最大 {:?}pt，300DPI 渲染超 {PIXEL_BUDGET} 像素上限，渲染 DPI 调整为 {dpi}",
                sizes
                    .iter()
                    .copied()
                    .reduce(|a, b| if a.0 * a.1 >= b.0 * b.1 { a } else { b })
            );
            extra_args.push("-constant".into());
            extra_args.push(format!(
                "org.audiveris.omr.image.ImageLoading.pdfResolution={dpi}"
            ));
        }
    }

    // 低分辨率图片自动放大后再送识别
    let input = prepare_input(&raw_input, upscale_width);

    // 进度换算需要总页数：PDF 用系统页数（拿不到时传 0，进度改为渐进式），单张图片就是 1 页
    let total_sheets = if is_pdf {
        crate::pdf::page_count(&raw_input)
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n > 0)
            .unwrap_or(0)
    } else {
        1
    };

    let db = Arc::clone(&state.db);
    let app = state.app_handle.clone();
    let job_id = job.id.clone();
    let score_id = job.score_id.clone();
    let queue = Arc::clone(&state.queue);
    let cancel_for_cb = Arc::clone(&cancel);

    let produced = run_batch(
        &engine,
        std::slice::from_ref(&input),
        &out_dir,
        cancel,
        &log_path,
        &extra_args,
        total_sheets,
        move |progress, line| {
            log::info!("[audiveris] {line}");
            let _ = db.update_job(&job_id, "running", progress, Some(line));
            let _ = app.emit(
                "omr://progress",
                OmrProgressEvent {
                    job_id: job_id.clone(),
                    score_id: score_id.clone(),
                    state: "running".into(),
                    progress,
                    message: Some(line.to_string()),
                },
            );
            if queue.is_cancel_requested(&job_id) {
                cancel_for_cb.cancel();
            }
        },
    )?;

    // 多乐章：Audiveris 会把多页 PDF 拆成多个 .mxl（original.mvt1.mxl / original.mvt2.mxl…），
    // 目录遍历顺序不可靠——实测取到过只有 5 小节的残片，表现为"识别没内容、播放只有几小节"。
    // 按"小节数 → 音符数"挑内容最多的那个。
    let mut best: Option<(PathBuf, String, usize, usize)> = None;
    for path in &produced {
        match mxl::load_musicxml_text(path) {
            Ok(text) => {
                let key = (mxl::count_measures(&text), mxl::count_pitched_notes(&text));
                if best.as_ref().is_none_or(|(_, _, m, n)| key > (*m, *n)) {
                    best = Some((path.clone(), text, key.0, key.1));
                }
            }
            Err(e) => log::warn!("读取识别产物 {} 失败，跳过：{e}", path.display()),
        }
    }
    let (mxl_path, xml_text, best_measures, _) = best.ok_or(OmrError::NoOutput)?;
    if produced.len() > 1 {
        log::info!(
            "识别产出 {} 个乐章，选用内容最多的 {}（{best_measures} 小节）",
            produced.len(),
            mxl_path.display()
        );
    }

    // 元数据 → 更新曲库
    let score_xml_path = out_dir.join("score.xml");
    std::fs::write(&score_xml_path, &xml_text)?;
    let meta = mxl::parse_meta(&xml_text)?;

    // Audiveris 产出几乎无音符 → 六线谱漏检，回退 VLM
    if mxl::count_pitched_notes(&xml_text) < 10 {
        log::info!("识别结果几乎无音符，疑似六线谱漏检，回退 AI 转录");
        return execute_tab_via_ai(state, job, score, &raw_input, &out_dir, &log_path);
    }

    let instrument = if meta.part_count <= 1 {
        "piano"
    } else {
        "other"
    };

    state.db.update_score_recognition(
        &score.id,
        &score_xml_path.to_string_lossy(),
        instrument,
        meta.title.as_deref(),
        meta.composer.as_deref(),
    )?;
    Ok(mxl_path)
}

/// TAB 图直接走 VLM 转录（跳过 Audiveris）
fn execute_tab_via_ai(
    state: &Arc<AppState>,
    job: &Job,
    score: &Score,
    input: &Path,
    out_dir: &Path,
    log_path: &Path,
) -> Result<PathBuf, OmrError> {
    let Some(cfg) = vlm::load_config(&state.db) else {
        return Err(OmrError::TabNotRecognized);
    };
    let msg = if cfg.thinking {
        "六线谱检出，AI 识别中（推理模式约需 1-5 分钟）…"
    } else {
        "六线谱检出，尝试 AI 识别…"
    };
    state.db.update_job(&job.id, "running", 60, Some(msg))?;
    let _ = state.app_handle.emit(
        "omr://progress",
        OmrProgressEvent {
            job_id: job.id.clone(),
            score_id: score.id.clone(),
            state: "running".into(),
            progress: 60,
            message: Some(msg.into()),
        },
    );
    match vlm::transcribe_tab(input, &cfg) {
        Ok(tex) if vlm::looks_like_alpha_tex(&tex) => {
            let atx_path = out_dir.join("score.atx");
            std::fs::write(&atx_path, &tex)?;
            {
                use std::io::Write;
                if let Ok(mut w) = std::fs::OpenOptions::new().append(true).open(log_path) {
                    let _ = writeln!(w, "=== AI 识别成功 (alphaTex {} 字符) ===", tex.len());
                    let _ = writeln!(w, "{tex}");
                }
            }
            state.db.update_score_recognition(
                &score.id,
                &atx_path.to_string_lossy(),
                "guitar",
                None,
                None,
            )?;
            log::info!("AI 六线谱识别成功 (alphaTex {} 字符)", tex.len());
            Ok(atx_path)
        }
        Ok(_) => {
            log::warn!("AI 输出不像 alphaTex，按失败处理");
            {
                use std::io::Write;
                if let Ok(mut w) = std::fs::OpenOptions::new().append(true).open(log_path) {
                    let _ = writeln!(w, "=== AI 输出不像 alphaTex，按失败处理 ===");
                }
            }
            Err(OmrError::TabNotRecognized)
        }
        Err(e) => {
            log::warn!("AI 六线谱识别失败: {e}");
            {
                use std::io::Write;
                if let Ok(mut w) = std::fs::OpenOptions::new().append(true).open(log_path) {
                    let _ = writeln!(w, "=== AI 六线谱识别失败: {e} ===");
                }
            }
            Err(OmrError::AiTabFailed(e))
        }
    }
}

fn emit_progress(
    state: &Arc<AppState>,
    job: &Job,
    state_name: &str,
    progress: i64,
    message: Option<&str>,
) {
    let _ = state.app_handle.emit(
        "omr://progress",
        OmrProgressEvent {
            job_id: job.id.clone(),
            score_id: job.score_id.clone(),
            state: state_name.to_string(),
            progress,
            message: message.map(|m| m.to_string()),
        },
    );
}

fn emit_done(
    state: &Arc<AppState>,
    job: &Job,
    ok: bool,
    score: Option<Score>,
    error: Option<String>,
) {
    let _ = state.app_handle.emit(
        "omr://done",
        OmrDoneEvent {
            job_id: job.id.clone(),
            score_id: job.score_id.clone(),
            ok,
            score,
            error,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_dpi_none_when_within_budget() {
        // 普通 A4（595x842pt）在 300DPI 下约 870 万像素，不超限 → 保持默认
        assert_eq!(pdf_render_dpi(&[(595.28, 841.89)]), None);
        assert_eq!(pdf_render_dpi(&[]), None);
        assert_eq!(pdf_render_dpi(&[(0.0, 0.0)]), None);
    }

    #[test]
    fn pdf_dpi_reduced_for_oversized_page() {
        // 用户实际报错的 PDF：2279x3401pt，300DPI 渲染 1.35 亿像素
        let dpi = pdf_render_dpi(&[(2279.06, 3401.57)]).expect("超限页应给出降级 DPI");
        assert!(dpi > 0 && dpi < 300, "DPI 应在 (0,300): {dpi}");
        // 降级后渲染像素必须落回预算内（留渲染取整余量）
        let px = 2279.06 * dpi as f64 / 72.0 * (3401.57 * dpi as f64 / 72.0);
        assert!(px <= PIXEL_BUDGET as f64, "降级后 {px} 仍超预算");
        // 且不能降得过头（不低于预算的 90%，避免无谓损失分辨率）
        assert!(px >= PIXEL_BUDGET as f64 * 0.9, "降级过猛: {px}");
    }

    #[test]
    fn dpi_uses_largest_page() {
        // 混合尺寸：按最大页算，保证最大的那页也过检
        let dpi = pdf_render_dpi(&[(595.28, 841.89), (2279.06, 3401.57)]).expect("含超限页应降级");
        let max_px = 2279.06 * dpi as f64 / 72.0 * (3401.57 * dpi as f64 / 72.0);
        assert!(max_px <= PIXEL_BUDGET as f64);
        // 普通页在该 DPI 下同样过检
        let small_px = 595.28 * dpi as f64 / 72.0 * (841.89 * dpi as f64 / 72.0);
        assert!(small_px <= PIXEL_BUDGET as f64);
    }

    #[test]
    fn upscale_respects_pixel_budget() {
        // 文件夹拼接出的长图：宽小、很高，直接放大到 2400 会超像素上限（Too large image）
        let (w, h) = (1000u32, 12000u32);
        let tw = upscale_width(w, h, 2400);
        assert!(tw > w, "仍应放大: {tw}");
        let px = tw as u64 * (h as u64 * tw as u64 / w as u64);
        assert!(px <= PIXEL_BUDGET, "放大后 {px} 超预算");
        // 普通小图不受影响：按目标宽放大
        assert_eq!(upscale_width(1000, 1000, 2400), 2400);
    }

    #[test]
    fn parses_sheet_and_step_from_real_log_lines() {
        // 用户实际日志（5 页 PDF，第 4 页正在跑 HEADS 时 UI 卡在 50%）
        let load = "INFO  [original#4]                 SheetStub 1278 | Loaded image #4 3608x5385 from /x.pdf";
        assert_eq!(parse_sheet_number(load), Some(4));
        assert_eq!(parse_sheet_step(load), None, "非 StepMonitoring 行不算步骤");

        let heads = "INFO  [original#4]            StepMonitoring 98   | HEADS";
        assert_eq!(parse_sheet_number(heads), Some(4));
        assert_eq!(parse_sheet_step(heads), Some(8));

        let page = "INFO  [original#5]            StepMonitoring 98   | PAGE";
        assert_eq!(parse_sheet_step(page), Some(SHEET_STEPS.len() - 1));

        assert_eq!(parse_sheet_number("no prefix at all"), None);
        assert_eq!(parse_sheet_step("ordinary message | PAGE"), None);
    }

    #[test]
    fn progress_tracks_page_and_step() {
        // 5 页 PDF：第 4 页 HEADS 时应约 64%，而不是固定 50%
        let at_heads = sheet_progress_percent(4, 8, 5);
        assert!(
            (60..70).contains(&at_heads),
            "第 4/5 页 HEADS 进度应约 64%: {at_heads}"
        );
        // 起点 / 最后一页最后一步 / 单调
        assert_eq!(sheet_progress_percent(1, 0, 5), 6);
        assert_eq!(sheet_progress_percent(5, SHEET_STEPS.len() - 1, 5), 90);
        let seq: Vec<i64> = (1..=5)
            .flat_map(|s| (0..SHEET_STEPS.len()).map(move |i| sheet_progress_percent(s, i, 5)))
            .collect();
        assert!(
            seq.windows(2).all(|w| w[0] <= w[1]),
            "进度不应回退: {seq:?}"
        );
        // 页数未知时仍有推进，且封顶 85%
        assert_eq!(sheet_progress_percent(1, 0, 0), 5);
        assert!(sheet_progress_percent(3, 10, 0) > sheet_progress_percent(2, 10, 0));
        assert!(sheet_progress_percent(50, 19, 0) <= 85);
    }
}
