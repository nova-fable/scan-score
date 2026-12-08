use serde::{Deserialize, Serialize};

/// 曲库条目
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    pub id: String,
    pub title: String,
    pub composer: Option<String>,
    /// piano | guitar | other
    pub instrument: String,
    /// pdf | png | jpg | musicxml | gp
    pub source_type: String,
    /// imported | processing | ready | failed
    pub status: String,
    pub original_path: Option<String>,
    pub musicxml_path: Option<String>,
    pub cover_path: Option<String>,
    /// 多页合并曲谱的原图页列表（绝对路径）
    #[serde(default)]
    pub pages: Vec<String>,
    /// 自定义标签(风格/难度等,JSON 数组存储)
    #[serde(default)]
    pub tags: Vec<String>,
    /// 原曲参考链接(YouTube/B站等,详情页一键打开)
    #[serde(default)]
    pub reference_url: Option<String>,
    /// 音符纠错编辑已保存过(重新识别会覆盖手改,弹确认时要提示)
    #[serde(default)]
    pub has_edits: bool,
    /// 导入源文件内容 sha256（去重用；老库条目为 None）
    #[serde(default)]
    pub content_hash: Option<String>,
    pub page_count: i64,
    pub error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 识别任务
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub score_id: String,
    /// 目前只有 omr
    pub kind: String,
    /// queued | running | done | failed | canceled
    pub state: String,
    pub progress: i64,
    pub message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub finished_at: Option<String>,
}

/// 曲库查询条件
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreQuery {
    pub query: Option<String>,
    pub instrument: Option<String>,
    pub status: Option<String>,
    /// 精确匹配一个标签
    #[serde(default)]
    pub tag: Option<String>,
}

/// 应用设置键值对
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub key: String,
    pub value: String,
}

/// 推送到前端的识别进度事件载荷
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmrProgressEvent {
    pub job_id: String,
    pub score_id: String,
    pub state: String,
    pub progress: i64,
    pub message: Option<String>,
}

/// 识别完成事件载荷
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmrDoneEvent {
    pub job_id: String,
    pub score_id: String,
    pub ok: bool,
    pub score: Option<Score>,
    pub error: Option<String>,
}

/// MIDI note-on 事件（跟随练习模式；note-off 不转发）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiNoteEvent {
    pub pitch: i32,
    pub velocity: i32,
    /// midir 单调时间戳（微秒）
    pub ts: u64,
}

/// MIDI 连接状态事件（设备拔出/断电时告知前端）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiStatusEvent {
    pub connected: bool,
    pub error: Option<String>,
}

/// 每首曲子的练习状态（跨会话恢复：速度/音量/循环/布局/缩放/A-B 区间/节拍器/预备拍）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeState {
    pub speed: f64,
    pub volume: f64,
    pub loop_enabled: bool,
    /// page | horizontal
    pub layout: String,
    pub scale: f64,
    pub ab_start: Option<i64>,
    pub ab_end: Option<i64>,
    #[serde(default)]
    pub metronome_enabled: bool,
    /// alphaTab 量程 0.0-3.0
    #[serde(default = "default_metronome_volume")]
    pub metronome_volume: f64,
    #[serde(default)]
    pub count_in_enabled: bool,
    /// 目标速度(BPM,练习爬梯的终点;空 = 未设置)
    #[serde(default)]
    pub target_bpm: Option<i64>,
    /// 自动速度爬梯：循环每过一遍按 ladder_step(BPM) 提速/回落
    #[serde(default)]
    pub ladder_enabled: bool,
    /// 每遍步进(BPM,默认 +2)
    #[serde(default = "default_ladder_step")]
    pub ladder_step: i64,
}

fn default_metronome_volume() -> f64 {
    1.5
}

fn default_ladder_step() -> i64 {
    2
}

/// A-B 循环段落(命名保存,一键切换)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbSegment {
    pub id: String,
    pub score_id: String,
    pub name: String,
    pub start_tick: i64,
    pub end_tick: i64,
    /// 该分段的目标速度(BPM;空 = 未设置)
    #[serde(default)]
    pub target_bpm: Option<i64>,
}

/// 小节标记：难点 / 备注 / 目标（每小节一条，kind 互斥切换）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarMark {
    pub id: String,
    pub score_id: String,
    /// 0-based 小节号
    pub bar_index: i64,
    /// "hard" 难点 | "note" 备注 | "target" 目标
    pub kind: String,
    pub text: String,
    pub created_at: String,
}

/// 练习打卡总览（每日目标 + 连续天数 + 今日推荐）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeGoals {
    /// 每日目标分钟（settings.practice_goal_min）
    pub goal_min: i64,
    /// 今日已练秒数
    pub today_seconds: i64,
    /// 连续达标天数（今天还没练满不算断——从今天或昨天往回数）
    pub streak: i64,
    /// 「今天该练哪首」推荐（最久没练优先，同久则距目标 BPM 最近者优先）
    pub suggestions: Vec<PracticeSuggestion>,
}

/// 练习推荐：结构化理由字段，前端负责文案（推荐不黑盒）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeSuggestion {
    pub score_id: String,
    pub title: String,
    /// 距上次练习的天数；None = 从未练过
    pub days_since: Option<i64>,
    /// 距目标 BPM 还差多少（未设目标或已达标 = None）
    pub gap_bpm: Option<i64>,
}

/// 练习统计:每曲合计
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PracticeStatRow {
    pub score_id: String,
    pub title: String,
    pub instrument: String,
    pub total_seconds: i64,
    pub sessions: i64,
    pub last_played_at: String,
}

/// 练习统计:按日合计(近 N 天)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyPractice {
    /// YYYY-MM-DD
    pub day: String,
    pub seconds: i64,
}

/// 速度练习记录:一条带 BPM 的练习日志(bpm 为空的历史行不会返回)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoRow {
    pub played_at: String,
    pub bpm: i64,
    pub seconds: i64,
    /// 练的是哪个已保存分段(整曲练习为 None)
    pub segment_id: Option<String>,
}

/// 速度爬梯汇总:每曲已录到的最快 BPM + 目标
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoStatRow {
    pub score_id: String,
    pub title: String,
    pub max_bpm: i64,
    pub target_bpm: Option<i64>,
}

/// 歌单
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub item_count: i64,
}

/// 歌单曲目(带顺序)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistItem {
    pub id: String,
    pub position: i64,
    pub score: Score,
}
