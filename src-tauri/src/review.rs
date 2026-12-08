//! OMR 结果的 AI 复核：把原图按「系统（system）」裁片，连同 Audiveris 产出的
//! 按小节摘要（pitch/duration 记号流）交给 VLM 对照，产出结构化差异 JSON。
//!
//! 只管"找不同、报差异"；真正的改谱走前端 score-edit 通道（用户确认后逐条应用）。
//!
//! 关键约定：
//! - 图片必须用「程序实际跑 OMR 的同款输入」：低分辨率图 OMR 前被放大成
//!   `<stem>.upscaled.png`（AGENTS.md 的坑：探针用原图、程序用放大图，线上才暴雷）
//! - PDF 走 `pdf::render_page` 逐页栅格化（macOS PDFKit/JXA、Windows pdfium）
//! - 小节编号：图中小节从左到右数 → 全曲绝对小节号 = 谱组起始号 + 序号 - 1。
//!   谱组起始号按小节线估算（双线/反复线按阈值合并），估偏时把 warning 带给前端，
//!   应用前由用户逐条确认——宁少勿错
//! - 失败要明确：没配 Key / 端点报错 / 流中断各自带原因，绝不影响已有 ready 状态

use std::path::{Path, PathBuf};

use image::{DynamicImage, GrayImage};
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::model::Score;
use crate::vlm;

// ---------------------------------------------------------------------------
// 结果类型
// ---------------------------------------------------------------------------

/// 一条复核差异（VLM 对照原图与 OMR 摘要后报告的疑似错误）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDiff {
    /// 全曲绝对小节号（1 起）
    pub bar: i64,
    /// 谱表号（1 起，从系统顶部往下数）
    pub staff: Option<i64>,
    /// 该谱表内第几个拍点（1 起；和弦算一个拍点，休止也算）
    pub beat: Option<i64>,
    /// pitch | duration | to_rest | to_note | delete | other
    pub kind: String,
    /// 差异的人类可读描述
    pub detail: String,
    /// 模型认为的当前内容（定位和弦内具体音用，可空）
    pub from: Option<String>,
    /// 应该是什么（音名如 D5 / F#4，或时值如 q/e/h/w/s，或文字说明）
    pub expected: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutcome {
    pub diffs: Vec<ReviewDiff>,
    /// 谱文中的小节总数
    pub bars: usize,
    /// 实际送审的图块数（≈ 谱组数）
    pub chunks: usize,
    /// 有差异的小节数（去重）
    pub bars_with_diffs: usize,
    /// 非致命问题（某图块解析失败 / 小节计数对不上等）
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewProgress {
    pub score_id: String,
    pub done: i64,
    pub total: i64,
    pub message: String,
}

// ---------------------------------------------------------------------------
// 谱面版面分析（sheet-layout.ts 的 Rust 移植：行中位数找谱线 → 聚类系统 → 带内找小节线）
// ---------------------------------------------------------------------------

const LINE_MEDIAN_MAX: u8 = 236; // 谱线行：中位数亮度低于背景（白纸≈250）
const DARK: u8 = 165; // 竖线像素灰度阈值
const SAMPLE_STEP: u32 = 4;

#[derive(Debug, Clone)]
pub struct SheetSystem {
    pub top: u32,
    pub bottom: u32,
    /// 合并双线后的小节线 x（升序；含系统起始线）
    pub barlines: Vec<u32>,
}

fn row_medians(img: &GrayImage) -> Vec<u8> {
    let (w, h) = (img.width(), img.height());
    let mut medians = Vec::with_capacity(h as usize);
    let mut buf: Vec<u8> = Vec::with_capacity((w / SAMPLE_STEP + 1) as usize);
    for y in 0..h {
        buf.clear();
        for x in (0..w).step_by(SAMPLE_STEP as usize) {
            buf.push(img.get_pixel(x, y)[0]);
        }
        buf.sort_unstable();
        medians.push(*buf.get(buf.len() / 2).unwrap_or(&255));
    }
    medians
}

fn dark_bands(medians: &[u8]) -> Vec<(u32, u32)> {
    let mut bands = Vec::new();
    let mut start: i64 = -1;
    for (y, &m) in medians.iter().enumerate() {
        if m < LINE_MEDIAN_MAX {
            if start < 0 {
                start = y as i64;
            }
        } else if start >= 0 {
            bands.push((start as u32, y as u32 - 1));
            start = -1;
        }
    }
    if start >= 0 {
        bands.push((start as u32, medians.len() as u32 - 1));
    }
    bands
}

/// 谱线行带 → 谱表行带。
/// 不同尺度的图差异巨大：放大扫描件上五线是一整块灰带（行中位数都 < 阈值），
/// 1600px 清晰渲染则每根线是独立 1-2px 带。统一做法：取线距 s（众数间距），
/// 按半径 s 做纵向膨胀再重新取带——一个谱表（5 根线，跨 ~4s）并成一条带。
/// 返回 (谱表带, 线距s)
fn staff_bands(medians: &[u8]) -> (Vec<(u32, u32)>, u32) {
    let bands = dark_bands(medians);
    if bands.is_empty() {
        return (Vec::new(), 1);
    }
    // 线距 s：相邻带的间距直方图里出现次数最多的值（谱线间距是图中最频繁的竖向间距）
    let mut hist: Vec<(u32, u32)> = Vec::new(); // (gap, count)
    for w in bands.windows(2) {
        let gap = w[1].0.saturating_sub(w[0].1 + 1);
        if gap == 0 || gap > 80 {
            continue;
        }
        match hist.iter_mut().find(|(g, _)| *g == gap) {
            Some(e) => e.1 += 1,
            None => hist.push((gap, 1)),
        }
    }
    let s = hist
        .iter()
        .max_by_key(|(_, c)| *c)
        .map(|(g, _)| *g)
        .unwrap_or(8)
        .max(2);
    // 相邻带间距 <= 1.6s 归入同一谱表；谱表带范围取真实首末谱线（不外扩，
    // 否则小节线按膨胀后的高度算占比会不达标）
    let merge_gap = (s as f64 * 1.6) as u32;
    let mut staves: Vec<(u32, u32)> = Vec::new();
    let mut cur = bands[0];
    for &(y0, y1) in &bands[1..] {
        if y0.saturating_sub(cur.1 + 1) <= merge_gap {
            cur.1 = y1;
        } else {
            staves.push(cur);
            cur = (y0, y1);
        }
    }
    staves.push(cur);
    // 一个谱表约 4s 高（≥3 根线才认）：砍掉明显不是谱表的碎片（标题文字行等）
    let min_h = s.saturating_mul(2);
    staves.retain(|(t, b)| b - t + 1 >= min_h);
    (staves, s)
}

/// 谱表分组为系统：每系统 staves_per_system 个谱表（来自谱文 <staves>，通常 2）。
/// 这样不依赖"谱表间距 vs 系统间距"的阈值——扫描件上两者常常只差 2-3 倍。
fn group_systems(staves: &[(u32, u32)], staves_per_system: usize) -> Vec<(u32, u32, usize)> {
    let s = staves_per_system.max(1);
    staves
        .chunks(s)
        .map(|g| {
            let top = g.first().map(|v| v.0).unwrap_or(0);
            let bottom = g.last().map(|v| v.1).unwrap_or(0);
            (top, bottom, g.len())
        })
        .collect()
}

/// 系统内小节线：该列必须在系统里超过半数的谱表上各有一条
/// 贯穿 ≥90% 谱表高的【连续】暗竖线——符干最长 ~3.5 线距（谱表高 ~4.5-5 线距，
/// 占比 ~0.75）够不到；累计计数会被符干+符头凑满，必须按连续段算。
/// 谱号/调号只出现在单谱表上，被"半数谱表"挡掉。
fn barline_columns(
    img: &GrayImage,
    staff_rows: &[(u32, u32)],
) -> Vec<u32> {
    let (w, h) = (img.width(), img.height());
    let need = staff_rows.len() / 2 + 1; // 严格过半（2 谱表要求 2，3 谱表要求 2）
    let mut hits: Vec<u32> = Vec::new();
    for x in 0..w {
        let mut crossed = 0usize;
        for &(t, b) in staff_rows {
            let t = t.min(h - 1);
            let b = b.min(h - 1);
            let span = (b - t + 1) as f64;
            let mut run = 0u32;
            let mut longest = 0u32;
            for y in t..=b {
                if img.get_pixel(x, y)[0] < DARK {
                    run += 1;
                    longest = longest.max(run);
                } else {
                    run = 0;
                }
            }
            if longest as f64 >= span * 0.9 {
                crossed += 1;
            }
        }
        if crossed >= need {
            hits.push(x);
        }
    }
    let mut cols: Vec<u32> = Vec::new();
    let mut run_start: i64 = -1;
    for i in 0..=hits.len() {
        let prev = i.checked_sub(1).map(|j| hits[j]);
        let cur = hits.get(i).copied();
        if let (Some(p), Some(c)) = (prev, cur) {
            if c - p <= 2 {
                continue;
            }
        }
        if run_start >= 0 {
            if let Some(p) = prev {
                cols.push(((run_start + p as i64) / 2) as u32);
            }
        }
        run_start = cur.map(|c| c as i64).unwrap_or(-1);
    }
    cols
}

/// 双线/反复线合并：间距小于图宽 1.5% 的两条线视为同一边界（取左缘，别裁掉小节内容）
fn merge_close_barlines(cols: &[u32], img_w: u32) -> Vec<u32> {
    let tol = (img_w as f64 * 0.015).max(8.0) as u32;
    let mut out: Vec<u32> = Vec::new();
    for &c in cols {
        match out.last_mut() {
            Some(last) if c - *last <= tol => {}
            _ => out.push(c),
        }
    }
    out
}

/// 探针调试：暴露谱表带与线距
#[doc(hidden)]
pub fn debug_staff_bands(gray: &GrayImage) -> (Vec<(u32, u32)>, u32) {
    staff_bands(&row_medians(gray))
}

/// 探针调试：暴露某系统（谱表行列表）的小节线列
#[doc(hidden)]
pub fn debug_barline_columns(gray: &GrayImage, staff_rows: &[(u32, u32)]) -> Vec<u32> {
    barline_columns(gray, staff_rows)
}

/// 分析一张谱图：谱线 → 谱表 → 系统 → 小节线。谱线不足返回 None。
/// `staves_per_system` 来自谱文 <staves>（归一化后单 part 谱通常 1 或 2）
pub fn analyze_layout(img: &DynamicImage, staves_per_system: usize) -> Option<Vec<SheetSystem>> {
    let gray = img.to_luma8();
    let (w, h) = (gray.width(), gray.height());
    if w < 80 || h < 80 {
        return None;
    }
    let (staves, _s) = staff_bands(&row_medians(&gray));
    if staves.is_empty() {
        return None;
    }
    let systems = group_systems(&staves, staves_per_system);
    if systems.is_empty() {
        return None;
    }
    Some(
        systems
            .into_iter()
            .map(|(top, bottom, staff_count)| {
                // 该系统的谱表行带（barline 判定的依据）：top..bottom 内的 staves
                let rows: Vec<(u32, u32)> = staves
                    .iter()
                    .copied()
                    .filter(|(t, b)| *t >= top.saturating_sub(4) && *b <= bottom + 4)
                    .collect();
                let _ = staff_count;
                SheetSystem {
                    top,
                    bottom,
                    barlines: merge_close_barlines(&barline_columns(&gray, &rows), w),
                }
            })
            .collect(),
    )
}

// ---------------------------------------------------------------------------
// 按小节摘要 MusicXML（合并后单 part 的 score.xml；多 part 也按小节位次归组）
// ---------------------------------------------------------------------------

const DUR_CODES: &[(&str, &str)] = &[
    ("whole", "w"),
    ("half", "h"),
    ("quarter", "q"),
    ("eighth", "e"),
    ("16th", "s"),
    ("32nd", "t"),
    ("64th", "u"),
    ("breve", "W"),
];

#[derive(Default)]
struct NoteAcc {
    chord: bool,
    rest: bool,
    grace: bool,
    step: String,
    alter: i32,
    octave: String,
    dur_type: String,
    dots: u32,
    staff: String,
}

impl NoteAcc {
    fn token(&self) -> String {
        let pitch = if self.rest {
            "r".to_string()
        } else if self.step.is_empty() {
            "?".to_string()
        } else {
            let acc = if self.alter > 0 {
                "#".repeat(self.alter as usize)
            } else if self.alter < 0 {
                "b".repeat((-self.alter) as usize)
            } else {
                String::new()
            };
            format!("{}{}{}", self.step, acc, self.octave)
        };
        let dur = DUR_CODES
            .iter()
            .find(|(name, _)| *name == self.dur_type)
            .map(|(_, c)| *c)
            .unwrap_or("?");
        let dots = ".".repeat(self.dots as usize);
        let grace = if self.grace { "g" } else { "" };
        format!("{grace}{pitch} {dur}{dots}")
    }
}

/// 每系统的谱表数：谱文首小节 <attributes><staves>，缺省 1
fn staves_per_system(xml: &str) -> usize {
    let m = xml.find("<staves>");
    let m_end = m.map(|i| i + "<staves>".len());
    if let Some(start) = m_end {
        if let Some(end) = xml[start..].find("</staves>") {
            if let Ok(n) = xml[start..start + end].trim().parse::<usize>() {
                return n.max(1);
            }
        }
    }
    1
}

/// 把 score.xml 摘成每小节一行记号流：`{s<staff>: tok, tok, ...}`（按 staff 分组、document 顺序）
/// 返回 Vec，下标 = 小节号 - 1。多 part 文档按 part 内小节位次合并到同一小节。
pub fn summarize_measures(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    // measure 序号按 part 分别走；所有 part 同位次的小节归到同一行
    let mut parts_measures: Vec<Vec<Vec<(u8, Vec<String>)>>> = Vec::new();
    let mut part_measures: Vec<Vec<(u8, Vec<String>)>> = Vec::new();
    let mut note: Option<NoteAcc> = None;
    let mut last_beat: Option<(u8, usize, usize)> = None; // (staff, group idx, beat idx) for <chord/>
    let mut tag_stack: Vec<String> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Empty(e)) => {
                // <chord/> <rest/> <grace/> <dot/> 都是空元素：直接落到当前音符上
                if let Some(n) = note.as_mut() {
                    match e.name().as_ref() {
                        b"chord" => n.chord = true,
                        b"rest" => n.rest = true,
                        b"grace" => n.grace = true,
                        b"dot" => n.dots += 1,
                        _ => {}
                    }
                }
            }
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                tag_stack.push(name.clone());
                match name.as_str() {
                    "part" => part_measures.clear(),
                    "measure" => {
                        part_measures.push(Vec::new());
                        last_beat = None;
                    }
                    "note" => note = Some(NoteAcc::default()),
                    _ => {}
                }
            }
            Ok(Event::Text(t)) => {
                if let (Some(n), Some(tag)) = (note.as_mut(), tag_stack.last().map(|s| s.as_str())) {
                    let text = t.unescape().map(|c| c.into_owned()).unwrap_or_default();
                    let val = text.trim();
                    match tag {
                        "step" => n.step = val.to_string(),
                        "alter" => n.alter = val.parse().unwrap_or(0),
                        "octave" => n.octave = val.to_string(),
                        "type" if n.dur_type.is_empty() => n.dur_type = val.to_string(),
                        "staff" => n.staff = val.to_string(),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).into_owned();
                match name.as_str() {
                    "chord" => {
                        if let Some(n) = note.as_mut() {
                            n.chord = true;
                        }
                    }
                    "rest" => {
                        if let Some(n) = note.as_mut() {
                            n.rest = true;
                        }
                    }
                    "grace" => {
                        if let Some(n) = note.as_mut() {
                            n.grace = true;
                        }
                    }
                    "dot" => {
                        if let Some(n) = note.as_mut() {
                            n.dots += 1;
                        }
                    }
                    "note" => {
                        if let (Some(n), Some(m)) = (note.take(), part_measures.last_mut()) {
                            let staff: u8 = n.staff.parse().unwrap_or(1);
                            // 该 staff 的 beat 列表
                            let entry = {
                                if let Some(pos) = m.iter().position(|(s, _)| *s == staff) {
                                    pos
                                } else {
                                    m.push((staff, Vec::new()));
                                    m.len() - 1
                                }
                            };
                            if n.chord {
                                // 并入同 staff 最后一个 beat
                                if let Some((s, gi, bi)) = last_beat {
                                    if s == staff {
                                        if let Some(tok) = m[gi].1.get_mut(bi) {
                                            let chord_pitch =
                                                n.token().split(' ').next().unwrap_or("?").to_string();
                                            *tok = format!("{tok}+{chord_pitch}");
                                        }
                                    }
                                }
                            } else {
                                m[entry].1.push(n.token());
                                last_beat = Some((staff, entry, m[entry].1.len() - 1));
                            }
                        }
                    }
                    "part" => {
                        // 把本 part 的小节按位次并入总表
                        for (i, m) in part_measures.drain(..).enumerate() {
                            if parts_measures.len() <= i {
                                parts_measures.push(Vec::new());
                            }
                            parts_measures[i].push(m);
                        }
                    }
                    _ => {}
                }
                if tag_stack.last().map(|s| s.as_str()) == Some(name.as_str()) {
                    tag_stack.pop();
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    parts_measures
        .iter()
        .map(|slots| {
            // 同一位次小节跨 part 合并：各 staff 分组按 part 顺序拼接
            // 谱表号沿用 XML 里的 <staff>（合并后的 doc 已把多 part 的谱表顺延编号）
            let mut groups: Vec<(u8, Vec<String>)> = Vec::new();
            for m in slots {
                for (staff, beats) in m {
                    if let Some(pos) = groups.iter().position(|(s, _)| s == staff) {
                        groups[pos].1.extend(beats.iter().cloned());
                    } else {
                        groups.push((*staff, beats.clone()));
                    }
                }
            }
            groups.sort_by_key(|(s, _)| *s);
            groups
                .iter()
                .map(|(s, beats)| format!("s{}: {}", s, beats.join(", ")))
                .collect::<Vec<_>>()
                .join("; ")
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 原图 ↔ 数字谱对照的小节几何（P2）
//
// 与复核共用版面分析。小节号分配：版面估算的小节数与谱文实际小节数常对不上
// （标题区/系统断开会被误计），所以把"真实小节号"按各谱组估算占比等比分配——
// 首末两端锚定（第一组从 1 开始，最后一组收到 bar_count），误差摊薄到全曲，
// 不会像顺序编号那样越往后漂得越远。
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarRect {
    /// 全曲绝对小节号（1 起）
    pub bar: i64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarPage {
    /// 供 read_score_asset 读取的图片路径（数据目录内）
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub bars: Vec<BarRect>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarMap {
    pub pages: Vec<BarPage>,
    pub warnings: Vec<String>,
}

/// 对照面板用的页面图：PDF 逐页渲染到 scores/<id>/renders/（持久化、数据目录内，
/// read_score_asset 才能读）；图片源直接用识别时的输入图
fn resolve_display_pages(data_dir: &Path, score: &Score) -> Result<Vec<PathBuf>, String> {
    let orig = score
        .original_path
        .as_deref()
        .ok_or_else(|| "该曲谱没有原始扫描件".to_string())?;
    let orig_path = PathBuf::from(orig);
    if !orig_path.exists() {
        return Err(format!("原始扫描件不存在：{orig}"));
    }
    let is_pdf = orig_path
        .extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);

    if is_pdf {
        let pages = crate::pdf::page_count(&orig_path).unwrap_or(1).max(1) as u32;
        let out_dir = data_dir.join("scores").join(&score.id).join("renders");
        std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建页面渲染目录失败: {e}"))?;
        let mut paths = Vec::new();
        for i in 0..pages {
            let out = out_dir.join(format!("page-{}.png", i + 1));
            if !out.exists() {
                crate::pdf::render_page(&orig_path, i, 1600, &out)?;
            }
            paths.push(out);
        }
        return Ok(paths);
    }

    for suffix in ["upscaled.png", "downscaled.png"] {
        let candidate = orig_path.with_extension(suffix);
        if candidate.exists() {
            return Ok(vec![candidate]);
        }
    }
    Ok(vec![orig_path])
}

/// 线性插值小节边界：barlines[u] 的连续版本（u 为小数下标，两端 clamp）
fn lerp_barline(barlines: &[u32], u: f64) -> f64 {
    if barlines.is_empty() {
        return 0.0;
    }
    let i = u.floor().clamp(0.0, (barlines.len() - 1) as f64) as usize;
    let frac = u - i as f64;
    let a = barlines[i] as f64;
    let b = barlines.get(i + 1).copied().unwrap_or(barlines[i]) as f64;
    a + (b - a) * frac
}

/// 计算全曲每个小节在原图上的矩形（页内像素坐标）。
/// `bar_count` 为谱面模型的真实小节数（前端给 masterBars.length；0 时用谱文摘要数）；
/// `staves` 为每系统谱表数（前端给 tracks[0].staves.length；0 时读谱文 <staves>）
pub fn bar_map(
    data_dir: &Path,
    score: &Score,
    bar_count: usize,
    staves: usize,
) -> Result<BarMap, String> {
    // bar_count / staves 至少一个缺省时才需要读谱文
    let xml = if bar_count == 0 || staves == 0 {
        let xml_path = score
            .musicxml_path
            .as_deref()
            .filter(|p| p.to_lowercase().ends_with(".xml"))
            .ok_or_else(|| "该曲谱没有 MusicXML，无法对齐小节".to_string())?;
        Some(std::fs::read_to_string(xml_path).map_err(|e| format!("读取谱文失败: {e}"))?)
    } else {
        None
    };

    let actual = if bar_count > 0 {
        bar_count
    } else {
        let n = summarize_measures(xml.as_deref().unwrap()).len();
        if n == 0 {
            return Err("谱文没有小节".into());
        }
        n
    };
    let sps = if staves > 0 {
        staves
    } else {
        staves_per_system(xml.as_deref().unwrap())
    };

    let paths = resolve_display_pages(data_dir, score)?;
    let mut warnings: Vec<String> = Vec::new();

    // 逐页分析，收集 (page_idx, image, systems)
    struct PageLayout {
        path: PathBuf,
        width: u32,
        height: u32,
        systems: Vec<SheetSystem>,
    }
    let mut layouts: Vec<PageLayout> = Vec::new();
    for (i, path) in paths.iter().enumerate() {
        let img = image::open(path).map_err(|e| format!("打开页面图 {} 失败: {e}", path.display()))?;
        let systems = analyze_layout(&img, sps).unwrap_or_default();
        if systems.is_empty() {
            warnings.push(format!("第 {} 页没分析出谱线系统", i + 1));
        }
        layouts.push(PageLayout {
            path: path.clone(),
            width: img.width(),
            height: img.height(),
            systems,
        });
    }
    let total_systems: usize = layouts.iter().map(|p| p.systems.len()).sum();
    if total_systems == 0 {
        return Err("原图没有分析出任何谱线系统，无法对齐小节".into());
    }

    // 等比分配小节号到谱组：cum_est 为估算小节数的累计
    let total_est: f64 = layouts
        .iter()
        .flat_map(|p| p.systems.iter())
        .map(|s| (s.barlines.len().saturating_sub(1)).max(1) as f64)
        .sum();
    if (total_est as usize) != actual {
        warnings.push(format!(
            "版面估算小节数 {} 与谱文小节数 {actual} 不一致，对照定位按等比分配",
            total_est as usize
        ));
    }

    let mut pages_out: Vec<BarPage> = Vec::new();
    let mut cum_est = 0f64;
    for page in &layouts {
        let mut bars: Vec<BarRect> = Vec::new();
        for sys in &page.systems {
            let est = (sys.barlines.len().saturating_sub(1)).max(1) as f64;
            let bar_start = ((actual as f64) * cum_est / total_est).round() as i64;
            cum_est += est;
            let bar_end = ((actual as f64) * cum_est / total_est).round() as i64;
            if bar_end <= bar_start {
                continue; // 该谱组分摊不到小节（误检的系统），跳过
            }
            // 组内：小节 u 坐标 0..est 线性映射到 [bar_start, bar_end]
            let share = (bar_end - bar_start) as f64;
            let pad = (sys.bottom - sys.top) as f64 * 0.18;
            for b in bar_start..bar_end {
                let u0 = (b - bar_start) as f64 * est / share;
                let u1 = (b + 1 - bar_start) as f64 * est / share;
                let x0 = lerp_barline(&sys.barlines, u0);
                let x1 = lerp_barline(&sys.barlines, u1);
                bars.push(BarRect {
                    bar: b + 1,
                    x: x0,
                    y: (sys.top as f64 - pad).max(0.0),
                    w: (x1 - x0).max(4.0),
                    h: (sys.bottom - sys.top) as f64 + pad * 2.0,
                });
            }
        }
        pages_out.push(BarPage {
            path: page.path.to_string_lossy().into_owned(),
            width: page.width,
            height: page.height,
            bars,
        });
    }

    Ok(BarMap {
        pages: pages_out,
        warnings,
    })
}

// ---------------------------------------------------------------------------
// 复核编排
// ---------------------------------------------------------------------------

const REVIEW_SYSTEM_PROMPT: &str = r#"你是乐谱校对专家。给你一段五线谱扫描图的裁片和 OMR 引擎对这段的识别摘要，任务是逐小节对照图片找出识别错误。

摘要记法：
- 每个小节形如 "s<谱表号>: 记号, 记号, ..."（多谱表用 ; 分隔，谱表从系统顶部往下数 1、2…）
- 记号：音名+八度（C4=中央C），和弦用 + 连接（C4+E4）；r=休止；g 前缀=装饰音
- 时值代码：w 全音符 h 二分 q 四分 e 八分 s 十六分 t 三十二分；后跟 . 为附点

仔细对照图片中每个小节的每个谱表。只报告你有把握的差异——漏音符、错音高、错时值、把音符认成休止、把休止认成音符、多出的音符。

只输出 JSON 数组，禁止任何其他内容。每个元素：
{"bar": 小节绝对编号, "staff": 谱表号, "beat": 该谱表内第几个记号(从1数), "kind": "pitch|duration|to_rest|to_note|delete|other", "from": "摘要里当前的内容(可选)", "expected": "应该是什么(音名如 D5、时值代码如 e，或文字)", "detail": "一句话说明差异"}
没有差异就输出 []。"#;

struct ReviewChunk {
    img: DynamicImage,
    first_bar: usize, // 1 起
    last_bar: usize,
}

/// 定位复核用的原图页（返回按页排列的图片路径，临时文件放 tmp）
fn resolve_review_images(_data_dir: &Path, score: &Score) -> Result<Vec<PathBuf>, String> {
    let orig = score
        .original_path
        .as_deref()
        .ok_or_else(|| "该曲谱没有原始扫描件，无法 AI 复核".to_string())?;
    let orig_path = PathBuf::from(orig);
    if !orig_path.exists() {
        return Err(format!("原始扫描件不存在：{orig}"));
    }
    let is_pdf = orig_path
        .extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);

    if is_pdf {
        let pages = crate::pdf::page_count(&orig_path).unwrap_or(1).max(1) as u32;
        let out_dir = std::env::temp_dir().join(format!("scanscore-review-{}", &score.id));
        std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建复核临时目录失败: {e}"))?;
        let mut paths = Vec::new();
        for i in 0..pages {
            let out = out_dir.join(format!("page-{}.png", i + 1));
            if !out.exists() {
                crate::pdf::render_page(&orig_path, i, 2000, &out)?;
            }
            paths.push(out);
        }
        return Ok(paths);
    }

    // 图片源：优先用 OMR 实际识别的图（低分辨率输入被放大成 <stem>.upscaled.png，
    // 超大图被缩成 <stem>.downscaled.png）——与引擎看到的是同一张
    for suffix in ["upscaled.png", "downscaled.png"] {
        let candidate = orig_path.with_extension(suffix);
        if candidate.exists() {
            return Ok(vec![candidate]);
        }
    }
    Ok(vec![orig_path])
}

/// 把每页的谱组切成复核图块：一个谱组一行…默认整块；小节太多（>5）按小节线横切 ≤4 小节/块
fn build_chunks(
    pages: &[(PathBuf, DynamicImage, Vec<SheetSystem>)],
    total_bars: usize,
    warnings: &mut Vec<String>,
) -> Vec<ReviewChunk> {
    const MAX_BARS_PER_CHUNK: usize = 4;
    let mut chunks = Vec::new();
    let mut next_bar = 1usize;

    for (page_path, img, systems) in pages {
        let (w, h) = (img.width(), img.height());
        for (si, sys) in systems.iter().enumerate() {
            if next_bar > total_bars {
                break;
            }
            let bars = (sys.barlines.len().saturating_sub(1)).max(1);
            let mut bounds: Vec<u32> = Vec::with_capacity(sys.barlines.len() + 1);
            if sys.barlines.is_empty() {
                bounds.push(0);
                bounds.push(w);
            } else {
                bounds.extend(sys.barlines.iter().copied());
            }
            // bounds[i-1]..bounds[i] 是第 i 个小节的横向范围（首末条是系统端线）
            let y0 = sys.top.saturating_sub((sys.bottom - sys.top) / 3 + 8);
            let y1 = (sys.bottom + (sys.bottom - sys.top) / 3 + 8).min(h - 1);

            let mut b = 0usize;
            while b < bars {
                let take = (bars - b).min(MAX_BARS_PER_CHUNK);
                let x0 = bounds[b].saturating_sub(24);
                let xr = bounds.get(b + take).copied().unwrap_or(w - 1);
                let x1 = (xr + 24).min(w - 1);
                let crop = img.crop_imm(x0, y0, x1 - x0 + 1, y1 - y0 + 1);
                let first = next_bar;
                let last = (next_bar + take - 1).min(total_bars);
                chunks.push(ReviewChunk {
                    img: crop,
                    first_bar: first,
                    last_bar: last,
                });
                b += take;
                next_bar += take;
            }
            if sys.barlines.is_empty() {
                warnings.push(format!(
                    "{} 第 {} 个谱组没找到小节线，按整段处理",
                    page_path
                        .file_name()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    si + 1
                ));
            }
        }
    }

    let estimated = next_bar - 1;
    if estimated != total_bars {
        warnings.push(format!(
            "版面估算小节数 {estimated} 与谱文小节数 {total_bars} 不一致，复核范围按两者较小值",
        ));
        // 超出谱文范围的块丢弃
        chunks.retain(|c| c.first_bar <= total_bars);
    }
    chunks
}

fn parse_diffs(raw: &str, first: usize, last: usize, warnings: &mut Vec<String>) -> Vec<ReviewDiff> {
    let Some(s) = raw.find('[') else {
        warnings.push(format!("模型未返回 JSON 数组（小节 {first}-{last}）"));
        return Vec::new();
    };
    // 流式解析：只取第一个完整 JSON 数组，模型尾巴上的第二段数组/散文不进来
    let parsed = serde_json::Deserializer::from_str(&raw[s..])
        .into_iter::<Vec<ReviewDiff>>()
        .next();
    match parsed.transpose() {
        Ok(diffs) => diffs
            .unwrap_or_default()
            .into_iter()
            .filter(|d| {
                let ok = d.bar >= first as i64 - 1 && d.bar <= last as i64 + 1;
                if !ok {
                    warnings.push(format!(
                        "模型返回越界小节号 {}（图块覆盖 {first}-{last}），已丢弃",
                        d.bar
                    ));
                }
                ok
            })
            .collect(),
        Err(e) => {
            warnings.push(format!("差异 JSON 解析失败（小节 {first}-{last}）: {e}"));
            Vec::new()
        }
    }
}

/// 复核主流程：加载谱文摘要 + 原图裁片 → 逐块送 VLM → 汇总差异。
/// `progress(done, total, message)` 汇报进度（命令层转成事件）。
pub fn review_score(
    db: &Db,
    _data_dir: &Path,
    score: &Score,
    score_xml: &str,
    progress: impl Fn(usize, usize, &str),
) -> Result<ReviewOutcome, String> {
    let cfg = vlm::load_config(db).ok_or_else(|| {
        "未配置 AI 接口——请先在「设置 → AI 六线谱识别」里填入 OpenAI 兼容端点和 Key（复核复用同一配置）"
            .to_string()
    })?;

    let summaries = summarize_measures(score_xml);
    if summaries.is_empty() {
        return Err("谱文没有可复核的小节".into());
    }
    let total_bars = summaries.len();

    let image_paths = resolve_review_images(_data_dir, score)?;

    let sps = staves_per_system(score_xml);

    // 逐页：打开 → 版面分析
    let mut pages: Vec<(PathBuf, DynamicImage, Vec<SheetSystem>)> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    for (i, path) in image_paths.iter().enumerate() {
        let img = image::open(path)
            .map_err(|e| format!("打开复核图 {} 失败: {e}", path.display()))?;
        match analyze_layout(&img, sps) {
            Some(systems) if !systems.is_empty() => pages.push((path.clone(), img, systems)),
            _ => {
                warnings.push(format!(
                    "第 {} 页没分析出谱线系统，该页不参与复核",
                    i + 1
                ));
            }
        }
    }
    if pages.is_empty() {
        return Err("原图没有分析出任何谱线系统，无法定位小节".into());
    }

    let chunks = build_chunks(&pages, total_bars, &mut warnings);
    if chunks.is_empty() {
        return Err("版面分析没有产出任何复核图块".into());
    }

    let total = chunks.len();
    let mut all_diffs: Vec<ReviewDiff> = Vec::new();
    for (i, chunk) in chunks.iter().enumerate() {
        progress(
            i + 1,
            total,
            &format!("复核小节 {}-{}（第 {}/{} 块）", chunk.first_bar, chunk.last_bar, i + 1, total),
        );
        let data_url = vlm::dynamic_image_data_url(&chunk.img)?;
        let summary = (chunk.first_bar..=chunk.last_bar)
            .filter_map(|b| {
                summaries
                    .get(b - 1)
                    .map(|s| format!("小节{b}: {s}"))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let user_text = format!(
            "图中是全曲第 {} 到 {} 小节（从左到右共 {} 个小节）。\nOMR 识别摘要：\n{}\n请输出差异 JSON。",
            chunk.first_bar,
            chunk.last_bar,
            chunk.last_bar - chunk.first_bar + 1,
            summary
        );
        let raw = vlm::chat_completion(
            &cfg,
            REVIEW_SYSTEM_PROMPT,
            vec![
                serde_json::json!({ "type": "image_url", "image_url": { "url": data_url } }),
                serde_json::json!({ "type": "text", "text": user_text }),
            ],
            "review",
        )?;
        all_diffs.extend(parse_diffs(&raw, chunk.first_bar, chunk.last_bar, &mut warnings));
    }

    all_diffs.sort_by_key(|d| d.bar);
    all_diffs.dedup_by(|a, b| {
        a.bar == b.bar && a.staff == b.staff && a.beat == b.beat && a.kind == b.kind
    });
    let bars_with_diffs = {
        let mut s: Vec<i64> = all_diffs.iter().map(|d| d.bar).collect();
        s.dedup();
        s.len()
    };
    Ok(ReviewOutcome {
        diffs: all_diffs,
        bars: total_bars,
        chunks: total,
        bars_with_diffs,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarize_basic_measure() {
        let xml = r#"<?xml version="1.0"?><score-partwise>
          <part id="P1">
            <measure number="1">
              <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type><staff>1</staff><voice>1</voice></note>
              <note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><type>quarter</type><staff>1</staff><voice>1</voice></note>
              <note><rest/><duration>8</duration><type>half</type><staff>2</staff><voice>2</voice></note>
            </measure>
            <measure number="2">
              <note><pitch><step>D</step><alter>1</alter><octave>5</octave></pitch><duration>2</duration><type>eighth</type><dot/><staff>1</staff><voice>1</voice></note>
            </measure>
          </part></score-partwise>"#;
        let s = summarize_measures(xml);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0], "s1: C4 q+E4; s2: r h");
        assert_eq!(s[1], "s1: D#5 e.");
    }

    #[test]
    fn summarize_multi_part_same_slots() {
        let xml = r#"<score-partwise>
          <part id="P1"><measure><note><pitch><step>C</step><octave>4</octave></pitch><type>quarter</type><staff>1</staff></note></measure></part>
          <part id="P2"><measure><note><pitch><step>C</step><octave>3</octave></pitch><type>quarter</type><staff>2</staff></note></measure></part>
        </score-partwise>"#;
        let s = summarize_measures(xml);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0], "s1: C4 q; s2: C3 q");
    }

    #[test]
    fn parse_diffs_extracts_json() {
        let mut w = Vec::new();
        let raw = "前言\n[{\"bar\":3,\"kind\":\"pitch\",\"detail\":\"应为D5\",\"staff\":1,\"beat\":2,\"expected\":\"D5\"}]\n后记";
        let diffs = parse_diffs(raw, 1, 5, &mut w);
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].bar, 3);
        assert_eq!(diffs[0].expected.as_deref(), Some("D5"));
    }

    #[test]
    fn parse_diffs_rejects_out_of_range() {
        let mut w = Vec::new();
        let diffs = parse_diffs("[{\"bar\":99,\"kind\":\"pitch\",\"detail\":\"x\"}]", 3, 6, &mut w);
        assert!(diffs.is_empty());
        assert_eq!(w.len(), 1);
    }

    #[test]
    fn parse_diffs_non_json_is_warning_not_error() {
        let mut w = Vec::new();
        let diffs = parse_diffs("我看不出差异", 1, 4, &mut w);
        assert!(diffs.is_empty());
        assert_eq!(w.len(), 1);
    }
}
