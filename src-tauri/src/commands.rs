//! Tauri commands：曲库 CRUD、导入、识别任务、设置。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::db::now;
use crate::import::{concat_images, natural_cmp};
use crate::model::{
    AbSegment, BarMark, DailyPractice, Job, OmrProgressEvent, Playlist, PlaylistItem,
    PracticeGoals, PracticeState, PracticeStatRow, Score, ScoreQuery, Setting, TempoRow,
    TempoStatRow,
};
use crate::omr::{self, AppState};
use crate::{mxl, pdf};

type Ctx<'a> = State<'a, Arc<AppState>>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ---------------------------------------------------------------------------
// 路径与安全校验
// ---------------------------------------------------------------------------

/// 仅允许访问应用数据目录内的文件（read_score_asset 防目录穿越）
fn ensure_inside_data_dir(state: &AppState, path: &Path) -> Result<(), String> {
    let canonical = path.canonicalize().map_err(err)?;
    let data_dir = state.data_dir.canonicalize().map_err(err)?;
    if canonical.starts_with(&data_dir) {
        Ok(())
    } else {
        Err("访问被拒绝：路径不在应用数据目录内".into())
    }
}

// ---------------------------------------------------------------------------
// 导入
// ---------------------------------------------------------------------------

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: Vec<Score>,
    pub skipped: Vec<String>,
    /// 内容哈希命中已有条目、等待用户决定的文件
    pub duplicates: Vec<ImportDup>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDup {
    pub path: String,
    /// 命中的已有条目
    pub existing: Score,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedImportResult {
    pub score: Option<Score>,
    /// 内容哈希命中的已有条目（score 为 None 时看这里）
    pub duplicate_of: Option<Score>,
}

/// 文件内容 sha256（流式读，不吃内存）
fn file_sha256(path: &Path) -> Result<String, String> {
    use sha2::Digest;
    use std::io::Read;
    let mut f = std::fs::File::open(path).map_err(|e| format!("读取文件失败 {e}"))?;
    let mut h = sha2::Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败 {e}"))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// 老库回填：给 content_hash 为空的条目补哈希（settings 打标只跑一次）
fn backfill_hashes(db: &crate::db::Db) {
    match db.get_setting("import_hashes_backfilled") {
        Ok(Some(_)) => return,
        Ok(None) => {}
        Err(e) => {
            log::warn!("读取回填标记失败: {e}");
            return;
        }
    }
    let rows = db.scores_missing_hash().unwrap_or_default();
    for (id, orig) in &rows {
        if let Some(p) = orig {
            if let Ok(h) = file_sha256(Path::new(p)) {
                let _ = db.set_content_hash(id, &h);
            }
        }
    }
    let _ = db.set_setting("import_hashes_backfilled", "1");
    if !rows.is_empty() {
        log::info!("导入去重：已回填 {} 条历史条目的内容哈希", rows.len());
    }
}

/// 弹出文件选择对话框。
/// 注意：必须放到后台线程执行——同步 command 运行在主线程，
/// 而 blocking_pick_files 阻塞主线程会与面板自身的事件循环死锁（转菊花）。
#[tauri::command]
pub async fn pick_import_files(app: AppHandle) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let files = app.dialog().file().add_filter(
            "乐谱文件",
            &[
                "pdf", "png", "jpg", "jpeg", "avif", "webp", "xml", "mxl", "musicxml", "gp",
                "gp3", "gp4", "gp5", "gpx", "tg",
            ],
        );
        match files.blocking_pick_files() {
            Some(items) => Ok(items
                .into_iter()
                .filter_map(|f| {
                    f.into_path()
                        .ok()
                        .map(|p| p.to_string_lossy().into_owned())
                })
                .collect()),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(err)?
}

/// 选择文件夹（用于"整本图片谱一次导入"）
#[tauri::command]
pub async fn pick_import_folder(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(app
            .dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(err)?
}

/// 列出文件夹内的乐谱图片/PDF（自然排序：page2 < page10）
#[tauri::command]
pub fn list_folder_scores(folder: String) -> Result<Vec<String>, String> {
    let dir = PathBuf::from(&folder);
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(err)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .filter(|p| {
            let ext = p
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            matches!(
                ext.as_str(),
                "png" | "jpg" | "jpeg" | "avif" | "webp" | "pdf"
            )
        })
        .collect();
    files.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));
    Ok(files
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

/// 合并导入：多张图片谱纵向拼接为一首曲子，一次识别产出连续的 MusicXML。
/// dup_action "keep" 时忽略去重命中；否则命中返回 duplicate_of。
#[tauri::command]
pub async fn import_merged(
    paths: Vec<String>,
    dup_action: Option<String>,
    state: Ctx<'_>,
) -> Result<MergedImportResult, String> {
    let state = Arc::clone(&state);
    let dup_action = dup_action.unwrap_or_else(|| "skip".into());
    tauri::async_runtime::spawn_blocking(move || import_merged_impl(&state, paths, &dup_action))
        .await
        .map_err(err)?
}

fn import_merged_impl(
    state: &AppState,
    paths: Vec<String>,
    dup_action: &str,
) -> Result<MergedImportResult, String> {
    // 只合并图片（PDF 本身已是多页，单独导入）
    let mut page_srcs: Vec<PathBuf> = Vec::new();
    for raw in &paths {
        let p = PathBuf::from(raw);
        if !p.exists() {
            continue;
        }
        let ext = p
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "avif" | "webp") {
            page_srcs.push(p);
        }
    }
    if page_srcs.len() < 2 {
        return Err("合并导入至少需要两张图片".into());
    }
    page_srcs.sort_by(|a, b| natural_cmp(&a.to_string_lossy(), &b.to_string_lossy()));

    backfill_hashes(&state.db);
    // 合并谱的内容哈希 = 各源文件哈希按页序串联再哈希（同一组图片重导可去重）
    let combined: String = {
        use sha2::Digest;
        let mut h = sha2::Sha256::new();
        for p in &page_srcs {
            let fh = file_sha256(p)?;
            h.update(fh.as_bytes());
            h.update(b"\n");
        }
        h.finalize().iter().map(|b| format!("{b:02x}")).collect()
    };
    if dup_action != "keep" {
        if let Some(existing) = state.db.find_score_by_hash(&combined).map_err(err)? {
            return Ok(MergedImportResult {
                score: None,
                duplicate_of: Some(existing),
            });
        }
    }

    let id = uuid::Uuid::new_v4().to_string();
    let score_dir = state.data_dir.join("scores").join(&id);
    let pages_dir = score_dir.join("pages");
    std::fs::create_dir_all(&pages_dir).map_err(err)?;

    // 每页复制/转码入库
    let mut pages: Vec<PathBuf> = Vec::with_capacity(page_srcs.len());
    for (i, src) in page_srcs.iter().enumerate() {
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let target = if matches!(ext.as_str(), "avif" | "webp") {
            let t = pages_dir.join(format!("page-{}.png", i + 1));
            if !convert_to_png(src, &t) {
                return Err(format!("第 {} 页图片转码失败", i + 1));
            }
            t
        } else {
            let t = pages_dir.join(format!("page-{}.{ext}", i + 1));
            std::fs::copy(src, &t).map_err(err)?;
            t
        };
        pages.push(target);
    }

    // 纵向拼接 → 识别输入
    let merged = score_dir.join("original.png");
    concat_images(&pages, &merged).map_err(err)?;

    // 封面 = 第一页（统一转 PNG）
    let cover = state.data_dir.join("covers").join(format!("{id}.png"));
    let _ = std::fs::create_dir_all(cover.parent().unwrap());
    if let Err(e) = image::open(&pages[0])
        .and_then(|img| img.save_with_format(&cover, image::ImageFormat::Png))
    {
        log::warn!("封面生成失败: {e}");
    }

    let title = page_srcs[0]
        .parent()
        .and_then(|d| d.file_name())
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "合并曲谱".into());

    let score = Score {
        id: id.clone(),
        title,
        composer: None,
        instrument: "other".into(),
        source_type: "png".into(),
        status: "imported".into(),
        original_path: Some(merged.to_string_lossy().into_owned()),
        musicxml_path: None,
        cover_path: Some(cover.to_string_lossy().into_owned()),
        pages: pages.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        page_count: pages.len() as i64,
        error_message: None,
        tags: Vec::new(),
        reference_url: None,
        has_edits: false,
        content_hash: Some(combined),
        created_at: now(),
        updated_at: now(),
    };
    state.db.insert_score(&score).map_err(err)?;
    Ok(MergedImportResult {
        score: Some(score),
        duplicate_of: None,
    })
}

fn classify(ext: &str) -> Option<(&'static str, &'static str)> {    // (source_type, 默认乐器)。avif/webp 归一化为 png（导入时经 sips 转码）
    match ext {
        "pdf" => Some(("pdf", "other")),
        "png" => Some(("png", "other")),
        "jpg" | "jpeg" => Some(("jpg", "other")),
        "avif" | "webp" => Some(("png", "other")),
        "xml" | "mxl" | "musicxml" => Some(("musicxml", "other")),
        "gp" | "gp3" | "gp4" | "gp5" | "gpx" | "gpif" | "tg" => Some(("gp", "guitar")),
        _ => None,
    }
}

/// avif/webp → png（macOS 内置 sips；Java ImageIO 不支持这两种格式，先转码才能送 OMR）
fn convert_to_png(src: &Path, target: &Path) -> bool {
    std::process::Command::new("sips")
        .arg("-s")
        .arg("format")
        .arg("png")
        .arg(src)
        .arg("--out")
        .arg(target)
        .output()
        .map(|o| o.status.success() && target.exists())
        .unwrap_or(false)
}

/// 导入文件：复制进应用数据目录并建立曲库条目（含 PDF 封面渲染，放后台线程）。
/// - MusicXML/GP：立即可用 (status=ready)
/// - PDF/图片：待识别 (status=imported)
/// 剪贴板图片直接导入(截图后 Ctrl/Cmd+V 或曲库「粘贴导入」):经 arboard 读图,
/// 落临时 PNG 后走标准导入管线;导入即复制进 scores/,临时文件用完即删。
#[tauri::command]
pub async fn import_clipboard_image(state: Ctx<'_>) -> Result<Option<Score>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut cb = arboard::Clipboard::new().map_err(|e| format!("无法访问剪贴板:{e}"))?;
        let img = cb.get_image().map_err(|e| format!("剪贴板里没有图片:{e}"))?;
        let buf = image::RgbaImage::from_raw(
            img.width as u32,
            img.height as u32,
            img.bytes.into_owned(),
        )
        .ok_or_else(|| "剪贴板图片数据无效".to_string())?;
        let tmp_dir = state.data_dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir).map_err(err)?;
        let tmp = tmp_dir.join(format!("clipboard-{}.png", uuid::Uuid::new_v4()));
        buf.save(&tmp).map_err(|e| format!("剪贴板图片落盘失败:{e}"))?;
        // 剪贴板是新内容，不去重（仍记录哈希）
        let res = import_files_impl(
            &state.db,
            &state.data_dir,
            vec![tmp.to_string_lossy().into_owned()],
            "keep",
        );
        let _ = std::fs::remove_file(&tmp);
        let imported = res?.imported.into_iter().next();
        Ok(imported)
    })
    .await
    .map_err(err)?
}

// ---- 录音自听 ----

/// 录音存进 scores/<id>/recordings/,文件名带时间戳;ext 限白名单
#[tauri::command]
pub async fn save_recording(
    score_id: String,
    bytes: Vec<u8>,
    ext: String,
    state: Ctx<'_>,
) -> Result<String, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let safe_ext = ext.to_lowercase();
        if !matches!(safe_ext.as_str(), "m4a" | "webm" | "ogg" | "mp3" | "wav") {
            return Err(format!("不支持的录音格式:{safe_ext}"));
        }
        let dir = state.data_dir.join("scores").join(&score_id).join("recordings");
        std::fs::create_dir_all(&dir).map_err(err)?;
        let name = format!(
            "rec-{}.{}",
            chrono::Local::now().format("%Y%m%d-%H%M%S"),
            safe_ext
        );
        let p = dir.join(name);
        std::fs::write(&p, bytes).map_err(|e| format!("录音落盘失败:{e}"))?;
        Ok(p.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn list_recordings(score_id: String, state: Ctx) -> Result<Vec<String>, String> {
    let dir = state.data_dir.join("scores").join(&score_id).join("recordings");
    let mut out: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_file() {
                out.push(p.to_string_lossy().into_owned());
            }
        }
    }
    out.sort();
    out.reverse(); // 新的在前
    Ok(out)
}

#[tauri::command]
pub fn delete_recording(path: String, state: Ctx) -> Result<(), String> {
    let p = PathBuf::from(&path);
    ensure_inside_data_dir(state.inner(), &p)?;
    std::fs::remove_file(&p).map_err(|e| format!("删除录音失败:{e}"))
}

// ---- 标签 ----

/// 导出谱面打印版 HTML(前端把渲染好的 SVG 拼好传过来),存入数据目录 exports/ 并返回路径。
#[tauri::command]
pub async fn export_print_html(
    score_id: String,
    title: String,
    html: String,
    state: Ctx<'_>,
) -> Result<String, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let dir = state.data_dir.join("exports");
        std::fs::create_dir_all(&dir).map_err(err)?;
        let safe: String = title
            .chars()
            .map(|c| if r#"\/:*?"<>|"#.contains(c) { '_' } else { c })
            .collect();
        let safe = safe.trim().replace(' ', "_");
        let base = if safe.is_empty() { "score" } else { &safe };
        let name = format!(
            "{base}-打印版-{}.html",
            &score_id[..8.min(score_id.len())]
        );
        let p = dir.join(name);
        std::fs::write(&p, html.as_bytes()).map_err(|e| format!("写入打印版失败:{e}"))?;
        Ok(p.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn set_score_tags(id: String, tags: Vec<String>, state: Ctx) -> Result<(), String> {
    state.db.set_score_tags(&id, &tags).map_err(err)
}

// ---- A-B 段落 ----

#[tauri::command]
pub fn list_ab_segments(score_id: String, state: Ctx) -> Result<Vec<AbSegment>, String> {
    state.db.list_ab_segments(&score_id).map_err(err)
}

#[tauri::command]
pub fn save_ab_segment(
    score_id: String,
    name: String,
    start_tick: i64,
    end_tick: i64,
    state: Ctx,
) -> Result<AbSegment, String> {
    let seg = AbSegment {
        id: uuid::Uuid::new_v4().to_string(),
        score_id,
        name: name.trim().to_string(),
        start_tick,
        end_tick,
        target_bpm: None,
    };
    state.db.insert_ab_segment(&seg).map_err(err)?;
    Ok(seg)
}

#[tauri::command]
pub fn delete_ab_segment(id: String, state: Ctx) -> Result<(), String> {
    state.db.delete_ab_segment(&id).map_err(err)
}

// ---- 小节标记 ----

const MARK_KINDS: [&str; 3] = ["hard", "note", "target"];

#[tauri::command]
pub fn list_marks(score_id: String, state: Ctx) -> Result<Vec<BarMark>, String> {
    state.db.list_marks(&score_id).map_err(err)
}

#[tauri::command]
pub fn set_mark(
    score_id: String,
    bar_index: i64,
    kind: String,
    text: String,
    state: Ctx,
) -> Result<BarMark, String> {
    if !MARK_KINDS.contains(&kind.as_str()) {
        return Err(format!("未知标记类型 {kind}（应为 hard/note/target）"));
    }
    if bar_index < 0 {
        return Err("小节号不能为负".to_string());
    }
    let mark = BarMark {
        id: uuid::Uuid::new_v4().to_string(),
        score_id,
        bar_index,
        kind,
        text: text.trim().to_string(),
        created_at: now(),
    };
    state.db.upsert_mark(&mark).map_err(err)?;
    Ok(mark)
}

#[tauri::command]
pub fn delete_mark(id: String, state: Ctx) -> Result<(), String> {
    state.db.delete_mark(&id).map_err(err)
}

#[tauri::command]
pub fn scores_with_marks(state: Ctx) -> Result<Vec<String>, String> {
    state.db.score_ids_with_marks().map_err(err)
}

// ---- 练习统计 ----

#[tauri::command]
pub fn add_practice_time(
    score_id: String,
    seconds: i64,
    bpm: Option<i64>,
    segment_id: Option<String>,
    state: Ctx,
) -> Result<(), String> {
    state
        .db
        .add_practice_log(&score_id, seconds, bpm, segment_id.as_deref())
        .map_err(err)
}

#[tauri::command]
pub fn list_practice_stats(state: Ctx) -> Result<Vec<PracticeStatRow>, String> {
    state.db.list_practice_stats().map_err(err)
}

#[tauri::command]
pub fn practice_daily(days: i64, state: Ctx) -> Result<Vec<DailyPractice>, String> {
    state.db.practice_daily(days).map_err(err)
}

/// 练习打卡总览：每日目标（settings.practice_goal_min，默认 15）+ 今日秒数 + streak + 推荐
#[tauri::command]
pub fn practice_goals(state: Ctx) -> Result<PracticeGoals, String> {
    state.db.practice_goals().map_err(err)
}

// ---- 速度练习闭环 ----

#[tauri::command]
pub fn practice_tempo(score_id: String, days: i64, state: Ctx) -> Result<Vec<TempoRow>, String> {
    state.db.practice_tempo(&score_id, days).map_err(err)
}

#[tauri::command]
pub fn list_tempo_stats(state: Ctx) -> Result<Vec<TempoStatRow>, String> {
    state.db.list_tempo_stats().map_err(err)
}

#[tauri::command]
pub fn set_segment_target(id: String, bpm: Option<i64>, state: Ctx) -> Result<(), String> {
    state.db.set_ab_segment_target(&id, bpm).map_err(err)
}

// ---- 歌单 ----

#[tauri::command]
pub fn create_playlist(name: String, state: Ctx) -> Result<Playlist, String> {
    state.db.create_playlist(name.trim()).map_err(err)
}

#[tauri::command]
pub fn delete_playlist(id: String, state: Ctx) -> Result<(), String> {
    state.db.delete_playlist(&id).map_err(err)
}

#[tauri::command]
pub fn list_playlists(state: Ctx) -> Result<Vec<Playlist>, String> {
    state.db.list_playlists().map_err(err)
}

#[tauri::command]
pub fn add_to_playlist(playlist_id: String, score_id: String, state: Ctx) -> Result<(), String> {
    state.db.add_to_playlist(&playlist_id, &score_id).map_err(err)
}

#[tauri::command]
pub fn remove_from_playlist(item_id: String, state: Ctx) -> Result<(), String> {
    state.db.remove_from_playlist(&item_id).map_err(err)
}

#[tauri::command]
pub fn list_playlist_items(playlist_id: String, state: Ctx) -> Result<Vec<PlaylistItem>, String> {
    state.db.list_playlist_items(&playlist_id).map_err(err)
}

#[tauri::command]
pub async fn import_files(
    paths: Vec<String>,
    dup_action: Option<String>,
    state: Ctx<'_>,
) -> Result<ImportResult, String> {
    let state = Arc::clone(&state);
    let dup_action = dup_action.unwrap_or_else(|| "skip".into());
    tauri::async_runtime::spawn_blocking(move || {
        import_files_impl(&state.db, &state.data_dir, paths, &dup_action)
    })
        .await
        .map_err(err)?
}

/// 单文件入库：复制/转码原文件、生成封面、解析 MusicXML 元数据。
/// 不插库——调用方决定 insert 还是 replace（覆盖导入）。
fn import_one(
    data_dir: &Path,
    src: &Path,
    ext: &str,
    id: &str,
    hash: &str,
) -> Result<Score, String> {
    let score_dir = data_dir.join("scores").join(id);
    std::fs::create_dir_all(&score_dir).map_err(err)?;

    // avif/webp 转成 png 后按 png 处理；其余原样复制
    let original = if matches!(ext, "avif" | "webp") {
        let target = score_dir.join("original.png");
        if !convert_to_png(src, &target) {
            return Err("avif/webp 转 png 失败".into());
        }
        target
    } else {
        let p = score_dir.join(format!("original.{ext}"));
        std::fs::copy(src, &p).map_err(err)?;
        p
    };

    let (source_type, default_instrument) = classify(ext).unwrap();

    // PDF/图片：生成封面
    let mut cover_path = None;
    let mut page_count = 0i64;
    if source_type == "pdf" {
        if let Some(n) = pdf::page_count(&original) {
            page_count = n;
        }
        let cover = data_dir.join("covers").join(format!("{id}.png"));
        let _ = std::fs::create_dir_all(cover.parent().unwrap());
        match pdf::render_first_page(&original, &cover) {
            Ok(()) => cover_path = Some(cover.to_string_lossy().into_owned()),
            Err(e) => log::warn!("封面生成失败: {e}"),
        }
    } else if matches!(source_type, "png" | "jpg") {
        // 图片源直接用原图做封面
        cover_path = Some(original.to_string_lossy().into_owned());
    }

    let mut title = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名".into());
    let mut composer = None;
    let mut instrument = default_instrument.to_string();
    let mut musicxml_path = None;
    let mut status = "imported";

    if source_type == "musicxml" {
        match mxl::load_musicxml_text(&original) {
            Ok(xml_text) => {
                let xml_file = score_dir.join("score.xml");
                std::fs::write(&xml_file, &xml_text).map_err(err)?;
                musicxml_path = Some(xml_file.to_string_lossy().into_owned());
                if let Ok(meta) = mxl::parse_meta(&xml_text) {
                    if let Some(t) = meta.title.filter(|t| !t.is_empty()) {
                        title = t;
                    }
                    composer = meta.composer;
                    if meta.part_count == 1 {
                        instrument = "piano".to_string();
                    }
                }
                status = "ready";
            }
            Err(e) => {
                log::warn!("MusicXML 解析失败: {e}");
                status = "failed";
            }
        }
    } else if source_type == "gp" {
        status = "ready";
    }

    Ok(Score {
        id: id.to_string(),
        title,
        composer,
        instrument,
        source_type: source_type.to_string(),
        status: status.to_string(),
        original_path: Some(original.to_string_lossy().into_owned()),
        musicxml_path,
        cover_path,
        pages: Vec::new(),
        tags: Vec::new(),
        reference_url: None,
        has_edits: false,
        content_hash: Some(hash.to_string()),
        page_count,
        error_message: None,
        created_at: now(),
        updated_at: now(),
    })
}

/// 覆盖导入前的清理：删掉条目目录里的旧原文件/合并页/旧谱文，
/// 保留 covers/ 与 renders/（会被同名覆盖）
fn wipe_score_payload(data_dir: &Path, id: &str) {
    let dir = data_dir.join("scores").join(id);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with("original.") || name == "score.xml" {
                let _ = std::fs::remove_file(e.path());
            } else if name == "pages" || name == "renders" {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
}

/// dup_action: "skip"(默认) | "keep"(保留两份) | "overwrite"(覆盖已有条目)
fn import_files_impl(
    db: &crate::db::Db,
    data_dir: &Path,
    paths: Vec<String>,
    dup_action: &str,
) -> Result<ImportResult, String> {
    backfill_hashes(db);
    let mut imported = Vec::new();
    let mut skipped = Vec::new();
    let mut duplicates = Vec::new();

    for raw in paths {
        let src = PathBuf::from(&raw);
        if !src.exists() {
            skipped.push(raw);
            continue;
        }
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if classify(&ext).is_none() {
            skipped.push(raw);
            continue;
        }
        let hash = match file_sha256(&src) {
            Ok(h) => h,
            Err(e) => {
                log::warn!("算哈希失败 {raw}: {e}");
                skipped.push(raw);
                continue;
            }
        };

        if let Some(existing) = db.find_score_by_hash(&hash).map_err(err)? {
            match dup_action {
                "keep" => {} // 照常导入，同一份留两条
                "overwrite" => {
                    wipe_score_payload(data_dir, &existing.id);
                    match import_one(data_dir, &src, &ext, &existing.id, &hash) {
                        Ok(s) => {
                            db.replace_score_original(
                                    &existing.id,
                                    s.original_path.as_deref().unwrap_or_default(),
                                    &s.source_type,
                                    &s.status,
                                    s.musicxml_path.as_deref(),
                                    s.cover_path.as_deref(),
                                    s.page_count,
                                    &hash,
                                )
                                .map_err(err)?;
                            if let Some(updated) = db.get_score(&existing.id).map_err(err)? {
                                imported.push(updated);
                            }
                        }
                        Err(e) => {
                            log::warn!("覆盖导入失败 {raw}: {e}");
                            skipped.push(raw);
                        }
                    }
                    continue;
                }
                _ => {
                    duplicates.push(ImportDup {
                        path: raw,
                        existing,
                    });
                    continue;
                }
            }
        }

        let id = uuid::Uuid::new_v4().to_string();
        match import_one(data_dir, &src, &ext, &id, &hash) {
            Ok(score) => {
                db.insert_score(&score).map_err(err)?;
                imported.push(score);
            }
            Err(e) => {
                log::warn!("导入失败 {raw}: {e}");
                skipped.push(raw);
            }
        }
    }

    Ok(ImportResult {
        imported,
        skipped,
        duplicates,
    })
}

/// 批量整理：统一标题（留空不动）/ 改乐器 / 加标签 / 移除标签
#[tauri::command]
pub fn batch_update_scores(
    ids: Vec<String>,
    title: Option<String>,
    instrument: Option<String>,
    add_tags: Option<Vec<String>>,
    remove_tags: Option<Vec<String>>,
    state: Ctx,
) -> Result<(), String> {
    state
        .db
        .batch_update_scores(
            &ids,
            title.as_deref(),
            instrument.as_deref(),
            &add_tags.unwrap_or_default(),
            &remove_tags.unwrap_or_default(),
        )
        .map_err(err)
}

// ---------------------------------------------------------------------------
// 曲库 CRUD
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_scores(query: Option<ScoreQuery>, state: Ctx) -> Result<Vec<Score>, String> {
    state
        .db
        .list_scores(&query.unwrap_or_default())
        .map_err(err)
}

#[tauri::command]
pub fn get_score(id: String, state: Ctx) -> Result<Option<Score>, String> {
    state.db.get_score(&id).map_err(err)
}

#[tauri::command]
pub fn update_score(
    id: String,
    title: String,
    composer: Option<String>,
    instrument: Option<String>,
    reference_url: Option<String>,
    state: Ctx,
) -> Result<Score, String> {
    let instrument = instrument.unwrap_or_else(|| "other".into());
    state
        .db
        .update_score_meta(&id, &title, composer.as_deref(), &instrument, reference_url.as_deref())
        .map_err(err)?;
    state.db.get_score(&id).map_err(err)?.ok_or_else(|| "条目不存在".into())
}

#[tauri::command]
pub fn delete_score(id: String, state: Ctx) -> Result<(), String> {
    // 删除文件目录与封面
    let score_dir = state.data_dir.join("scores").join(&id);
    if score_dir.exists() {
        std::fs::remove_dir_all(&score_dir).map_err(err)?;
    }
    let cover = state.data_dir.join("covers").join(format!("{id}.png"));
    if cover.exists() {
        let _ = std::fs::remove_file(&cover);
    }
    state.db.delete_score(&id).map_err(err)?;
    Ok(())
}

/// 读取曲库资产（乐谱文件/封面）给前端渲染；仅限应用数据目录内
#[tauri::command]
pub fn read_score_asset(path: String, state: Ctx) -> Result<Vec<u8>, String> {
    let p = PathBuf::from(&path);
    ensure_inside_data_dir(state.inner(), &p)?;
    std::fs::read(&p).map_err(err)
}

/// 用系统默认程序打开原扫描件（PDF / 图片）——缩放、翻页、打印交给系统查看器，
/// 比内嵌的 40% 高对照层好用。走 Rust 侧而不是前端 openPath：免配路径 scope，
/// 并且能带回具体失败原因。
#[tauri::command]
pub fn open_score_asset(path: String, state: Ctx) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("文件不存在：{path}"));
    }
    ensure_inside_data_dir(state.inner(), &p)?;
    tauri_plugin_opener::open_path(&p, None::<&str>)
        .map_err(|e| format!("无法用系统程序打开「{}」：{e}", p.display()))
}

// ---------------------------------------------------------------------------
// 识别任务
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn start_recognition(score_ids: Vec<String>, state: Ctx) -> Result<Vec<Job>, String> {
    let mut jobs = Vec::new();
    for score_id in score_ids {
        // 已 ready 的不重复排队
        if let Ok(Some(score)) = state.db.get_score(&score_id) {
            if score.status == "ready" || score.status == "processing" {
                continue;
            }
        }
        let job = Job {
            id: uuid::Uuid::new_v4().to_string(),
            score_id: score_id.clone(),
            kind: "omr".into(),
            state: "queued".into(),
            progress: 0,
            message: None,
            created_at: now(),
            updated_at: now(),
            finished_at: None,
        };
        state.db.insert_job(&job).map_err(err)?;
        state
            .db
            .update_score_status(&score_id, "processing", None)
            .map_err(err)?;
        jobs.push(job);
    }
    if !jobs.is_empty() {
        state.queue.notify();
    }
    Ok(jobs)
}

#[tauri::command]
pub fn cancel_recognition(job_id: String, state: Ctx) -> Result<(), String> {
    state.queue.request_cancel(&job_id);
    Ok(())
}

#[tauri::command]
pub fn list_jobs(score_id: Option<String>, state: Ctx) -> Result<Vec<Job>, String> {
    state.db.list_jobs(score_id.as_deref()).map_err(err)
}

// ---------------------------------------------------------------------------
// 练习状态
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_practice_state(
    state: Ctx,
    score_id: String,
) -> Result<Option<PracticeState>, String> {
    state
        .db
        .get_practice_state(&score_id)
        .map_err(|e| format!("读取练习状态失败: {e}"))
}

#[tauri::command]
pub fn set_practice_state(
    state: Ctx,
    score_id: String,
    practice: PracticeState,
) -> Result<(), String> {
    state
        .db
        .set_practice_state(&score_id, &practice)
        .map_err(|e| format!("保存练习状态失败: {e}"))
}

// 设置
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_settings(state: Ctx) -> Result<Vec<Setting>, String> {
    let keys = ["engine_path", "vlm_api_base", "vlm_api_key", "vlm_model", "vlm_thinking", "upscale_width", "audiveris_args"];
    Ok(keys
        .iter()
        .filter_map(|k| {
            state
                .db
                .get_setting(k)
                .ok()
                .flatten()
                .map(|v| Setting { key: k.to_string(), value: v })
        })
        .collect())
}

#[tauri::command]
pub fn set_setting(key: String, value: String, state: Ctx) -> Result<(), String> {
    if !matches!(
        key.as_str(),
        "engine_path" | "vlm_api_base" | "vlm_api_key" | "vlm_model" | "vlm_thinking" | "upscale_width" | "audiveris_args"
    ) {
        return Err(format!("未知设置项: {key}"));
    }
    state.db.set_setting(&key, &value).map_err(err)
}

// ---- 跟随练习：MIDI 输入 ----

/// 枚举系统当前可见的 MIDI 输入设备（蓝牙键盘经系统配对后即为普通端口）
#[tauri::command]
pub fn list_midi_inputs() -> Vec<String> {
    crate::midi::MidiListener::list_ports()
}

/// 连接指定 MIDI 输入设备，note-on 事件经 midi://note 转发前端
#[tauri::command]
pub async fn start_midi_listener(device: String, state: Ctx<'_>) -> Result<(), String> {
    let midi = Arc::clone(&state.midi);
    let handle = state.app_handle.clone();
    tauri::async_runtime::spawn_blocking(move || midi.start(&device, handle))
        .await
        .map_err(err)?
}

#[tauri::command]
pub fn stop_midi_listener(state: Ctx) -> Result<(), String> {
    state.midi.stop();
    Ok(())
}

/// 拉取 VLM 平台的模型列表（OpenAI 兼容 GET /models）
#[tauri::command]
pub async fn fetch_vlm_models(api_base: String, api_key: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::vlm::fetch_models(&api_base, &api_key))
        .await
        .map_err(err)?
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub data_dir: String,
    pub resource_dir: Option<String>,
    pub engine_found: bool,
    pub engine_path: Option<String>,
    pub vlm_configured: bool,
}

#[tauri::command]
pub fn get_app_info(state: Ctx) -> Result<AppInfo, String> {
    let engine = omr::resolve_engine(state.inner()).ok();
    Ok(AppInfo {
        data_dir: state.data_dir.to_string_lossy().into_owned(),
        resource_dir: state
            .resource_dir
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        engine_found: engine.is_some(),
        engine_path: engine.map(|c| c.launcher.to_string_lossy().into_owned()),
        vlm_configured: crate::vlm::load_config(state.inner().db.as_ref()).is_some(),
    })
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/// 弹出保存对话框，返回用户选择的目标路径（未选择返回 None）。
/// 与 pick_import_files 同理：必须在后台线程阻塞等待。
#[tauri::command]
pub async fn pick_save_path(file_name: String, ext: String, app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 必须是 save_file（保存面板）：pick_file 会弹出「打开文件」面板，
        // 用户只能挑一个已存在的文件，没法命名/选保存位置——导出体验直接坏掉
        let path = app
            .dialog()
            .file()
            .set_file_name(&file_name)
            .add_filter(&format!("{ext} 文件"), &[ext.as_str()])
            .blocking_save_file();
        Ok(path
            .map(|p| p.into_path().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
            .filter(|s| !s.is_empty()))
    })
    .await
    .map_err(err)?
}

/// 把前端生成的字节（如 MIDI 导出）写到用户指定路径
#[tauri::command]
pub fn write_export_bytes(path: String, bytes: Vec<u8>, state: Ctx) -> Result<(), String> {
    let p = PathBuf::from(&path);
    // 目录必须已存在或可创建；不做数据目录限制（路径由用户对话框选择）
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    let _ = &state;
    std::fs::write(&p, &bytes).map_err(err)
}

/// 导出曲谱源文件（识别产物 score.xml 或原始 GP/MusicXML）到目标路径
#[tauri::command]
pub fn export_score_source(id: String, target: String, state: Ctx) -> Result<(), String> {
    let score = state
        .db
        .get_score(&id)
        .map_err(err)?
        .ok_or_else(|| "条目不存在".to_string())?;
    let src = score
        .musicxml_path
        .or(score.original_path)
        .ok_or_else(|| "没有可导出的乐谱文件".to_string())?;
    std::fs::copy(&src, &target).map_err(err)?;
    Ok(())
}

/// 测试 VLM 服务连通性（用当前表单值，不必先保存）
#[tauri::command]
pub async fn test_vlm_connection(
    api_base: String,
    api_key: String,
    model: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = crate::vlm::VlmConfig {
            api_base: api_base.trim().trim_end_matches('/').to_string(),
            api_key: api_key.trim().to_string(),
            model: model.trim().to_string(),
            thinking: false, // 连通性测试与推理无关
        };
        crate::vlm::ping(&cfg)
    })
    .await
    .map_err(err)?
}

/// 读取识别任务的引擎日志
#[tauri::command]
pub fn read_job_log(job_id: String, state: Ctx) -> Result<Option<String>, String> {
    let job = state
        .db
        .get_job(&job_id)
        .map_err(err)?
        .ok_or_else(|| "任务不存在".to_string())?;
    let log_path = state
        .data_dir
        .join("scores")
        .join(&job.score_id)
        .join(format!("job-{job_id}.log"));
    if !log_path.exists() {
        return Ok(None);
    }
    Some(std::fs::read_to_string(&log_path).map_err(err)).transpose()
}


/// 保存 AI 六线谱产出的 alphaTex（人工校对）
#[tauri::command]
pub fn save_alpha_tex(score_id: String, content: String, state: Ctx) -> Result<Score, String> {
    let score = state
        .db
        .get_score(&score_id)
        .map_err(err)?
        .ok_or_else(|| "条目不存在".to_string())?;
    let atx = score
        .musicxml_path
        .filter(|p| p.ends_with(".atx"))
        .ok_or_else(|| "该曲谱不是 alphaTex（仅支持 AI 六线谱识别结果）".to_string())?;
    if !content.trim_start().starts_with('\\') {
        return Err("内容不是合法的 alphaTex（应以 \\ 开头）".into());
    }
    std::fs::write(&atx, &content).map_err(err)?;
    state
        .db
        .get_score(&score_id)
        .map_err(err)?
        .ok_or_else(|| "条目不存在".into())
}

/// 保存音符纠错编辑后的 MusicXML（写回 OMR/导入落盘的 score.xml，置 has_edits 供重新识别时警告覆盖）
#[tauri::command]
pub fn save_score_xml(score_id: String, content: String, state: Ctx) -> Result<Score, String> {
    let score = state
        .db
        .get_score(&score_id)
        .map_err(err)?
        .ok_or_else(|| "条目不存在".to_string())?;
    let xml_path = score
        .musicxml_path
        .filter(|p| p.to_lowercase().ends_with(".xml"))
        .ok_or_else(|| "该曲谱没有可写回的 MusicXML 文件".to_string())?;
    let trimmed = content.trim_start();
    if !trimmed.starts_with("<?xml") && !trimmed.starts_with("<score-partwise") {
        return Err("内容不是合法的 MusicXML（应以 <?xml 或 <score-partwise 开头）".into());
    }
    std::fs::write(&xml_path, &content).map_err(err)?;
    state.db.set_score_has_edits(&score_id, true).map_err(err)?;
    state
        .db
        .get_score(&score_id)
        .map_err(err)?
        .ok_or_else(|| "条目不存在".into())
}


// ---------------------------------------------------------------------------
// AI 复核（VLM 对照原图审 OMR 结果，产出结构化差异；改谱走前端 score-edit）
// ---------------------------------------------------------------------------

/// 对一首 OMR 谱跑 VLM 复核。
/// `score_xml` 由前端传入——必须是用户当前看到的归一化谱文（合并单 part 后那份），
/// 保证差异里的小节号与前端 score-edit 上下文严格对齐。
/// 进度经 review://progress 事件推送；复核失败只影响本次调用，不动 score 状态。
#[tauri::command]
pub async fn review_omr(
    score_id: String,
    score_xml: String,
    state: Ctx<'_>,
) -> Result<crate::review::ReviewOutcome, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Emitter;
        let score = state
            .db
            .get_score(&score_id)
            .map_err(err)?
            .ok_or_else(|| "条目不存在".to_string())?;
        if score.status != "ready" {
            return Err("谱面尚未识别完成，无法复核".to_string());
        }
        let app = state.app_handle.clone();
        let sid = score_id.clone();
        crate::review::review_score(
            &state.db,
            &state.data_dir,
            &score,
            &score_xml,
            move |done, total, message| {
                let _ = app.emit(
                    "review://progress",
                    crate::review::ReviewProgress {
                        score_id: sid.clone(),
                        done: done as i64,
                        total: total as i64,
                        message: message.to_string(),
                    },
                );
            },
        )
    })
    .await
    .map_err(err)?
}

/// 原图↔数字谱对照：每个小节在原图上的像素矩形（页面图含在返回值里，
/// PDF 谱渲染到 scores/<id>/renders/ 持久化）。bar_count 由前端给
/// 谱面模型的 masterBars.length；0 时回落到谱文摘要数。
#[tauri::command]
pub async fn score_bar_map(
    score_id: String,
    bar_count: i64,
    staves: i64,
    state: Ctx<'_>,
) -> Result<crate::review::BarMap, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let score = state
            .db
            .get_score(&score_id)
            .map_err(err)?
            .ok_or_else(|| "条目不存在".to_string())?;
        crate::review::bar_map(
            &state.data_dir,
            &score,
            bar_count.max(0) as usize,
            staves.max(0) as usize,
        )
    })
    .await
    .map_err(err)?
}

/// 导出曲库备份 zip（用户经对话框选择位置）
#[tauri::command]
pub async fn export_backup(target: String, state: Ctx<'_>) -> Result<(), String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || crate::backup::export_backup(&state, Path::new(&target)))
        .await
        .map_err(err)?
}

/// 从备份 zip 恢复（覆盖现有数据，恢复后需重启应用）
#[tauri::command]
pub async fn import_backup(source: String, state: Ctx<'_>) -> Result<usize, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || crate::backup::import_backup(&state, Path::new(&source)))
        .await
        .map_err(err)?
}


#[tauri::command]
pub async fn pick_backup_target(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(app
            .dialog()
            .file()
            .set_file_name("scan-score-backup.zip")
            .add_filter("备份文件", &["zip"])
            .blocking_save_file()
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn pick_backup_source(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(app
            .dialog()
            .file()
            .add_filter("备份文件", &["zip"])
            .blocking_pick_file()
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(err)?
}

/// 测试事件通道（开发用）
#[tauri::command]
pub fn emit_test_progress(state: Ctx) -> Result<(), String> {
    use tauri::Emitter;
    state
        .app_handle
        .emit(
            "omr://progress",
            OmrProgressEvent {
                job_id: "test".into(),
                score_id: "test".into(),
                state: "running".into(),
                progress: 42,
                message: Some("测试事件".into()),
            },
        )
        .map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use crate::model::ScoreQuery;

    /// 去重全流程：导入 → 重导命中 → 保留两份 → 覆盖已有
    #[test]
    fn import_dedup_flow() {
        let dir = std::env::temp_dir().join(format!("scanscore-import-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir.join("library.db")).unwrap();

        // 内容任意的假 png（classify 只看扩展名；导入不解码图片）
        let src = dir.join("a.png");
        std::fs::write(&src, b"PNGDATA").unwrap();
        let p = || vec![src.to_string_lossy().into_owned()];

        let r1 = import_files_impl(&db, &dir, p(), "skip").unwrap();
        assert_eq!(r1.imported.len(), 1);
        assert!(r1.duplicates.is_empty());
        let first_id = r1.imported[0].id.clone();
        assert_eq!(r1.imported[0].content_hash.as_deref().map(|h| h.len()), Some(64));

        // 同一文件再导 → 进 duplicates 不产生新条目
        let r2 = import_files_impl(&db, &dir, p(), "skip").unwrap();
        assert!(r2.imported.is_empty());
        assert_eq!(r2.duplicates.len(), 1);
        assert_eq!(r2.duplicates[0].existing.id, first_id);

        // keep → 保留两份
        let r3 = import_files_impl(&db, &dir, p(), "keep").unwrap();
        assert_eq!(r3.imported.len(), 1);
        assert_ne!(r3.imported[0].id, first_id);

        // overwrite → 复用先建的条目 id（内容一样，LIMIT 1 命中最早那条）
        let r4 = import_files_impl(&db, &dir, p(), "overwrite").unwrap();
        assert_eq!(r4.imported.len(), 1);
        assert_eq!(r4.imported[0].id, first_id);

        let all = db.list_scores(&ScoreQuery::default()).unwrap();
        assert_eq!(all.len(), 2); // 覆盖不产生新行
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 小节标记：存/改/删/按曲筛选 + 重开库仍在（FK 需要真实 score 行）
    #[test]
    fn marks_roundtrip_and_persist() {
        let dir = std::env::temp_dir().join(format!("scanscore-marks-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("library.db");
        let src = dir.join("a.png");
        std::fs::write(&src, b"PNGDATA").unwrap();

        let sid;
        {
            let db = Db::open(&db_path).unwrap();
            let r = import_files_impl(&db, &dir, vec![src.to_string_lossy().into_owned()], "skip").unwrap();
            sid = r.imported[0].id.clone();

            let m1 = crate::model::BarMark {
                id: "m1".into(),
                score_id: sid.clone(),
                bar_index: 3,
                kind: "hard".into(),
                text: "左手难点".into(),
                created_at: now(),
            };
            db.upsert_mark(&m1).unwrap();
            // 同小节再打 → 覆盖 kind/text 不新增
            let m1b = crate::model::BarMark { kind: "note".into(), text: "其实还行".into(), ..m1.clone() };
            db.upsert_mark(&m1b).unwrap();
            db.upsert_mark(&crate::model::BarMark {
                id: "m2".into(), score_id: sid.clone(), bar_index: 8,
                kind: "target".into(), text: String::new(), created_at: now(),
            }).unwrap();

            let list = db.list_marks(&sid).unwrap();
            assert_eq!(list.len(), 2);
            assert_eq!(list[0].bar_index, 3);
            assert_eq!(list[0].kind, "note"); // upsert 覆盖了 hard
            assert_eq!(list[0].text, "其实还行");
            assert_eq!(db.score_ids_with_marks().unwrap(), vec![sid.clone()]);

            db.delete_mark("m2").unwrap();
            assert_eq!(db.list_marks(&sid).unwrap().len(), 1);
        }

        // 重开库（应用重启等价）：标记还在
        let db2 = Db::open(&db_path).unwrap();
        let list = db2.list_marks(&sid).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].text, "其实还行");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
