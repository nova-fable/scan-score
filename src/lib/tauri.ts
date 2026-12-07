// Tauri 后端 API 的类型化封装
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Score {
  id: string;
  title: string;
  composer: string | null;
  instrument: "piano" | "guitar" | "other";
  sourceType: "pdf" | "png" | "jpg" | "musicxml" | "gp";
  status: "imported" | "processing" | "ready" | "failed";
  originalPath: string | null;
  musicxmlPath: string | null;
  coverPath: string | null;
  pages: string[];
  /// 自定义标签
  tags: string[];
  /// 原曲参考链接（YouTube/B站等）
  referenceUrl: string | null;
  /// 音符纠错编辑已保存过（重新识别会覆盖手改）
  hasEdits: boolean;
  pageCount: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScoreQuery {
  query?: string;
  instrument?: string;
  status?: string;
  tag?: string;
}

export interface Job {
  id: string;
  scoreId: string;
  kind: string;
  state: "queued" | "running" | "done" | "failed" | "canceled";
  progress: number;
  message: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface OmrProgressEvent {
  jobId: string;
  scoreId: string;
  state: string;
  progress: number;
  message: string | null;
}

export interface OmrDoneEvent {
  jobId: string;
  scoreId: string;
  ok: boolean;
  score: Score | null;
  error: string | null;
}

export interface AppInfo {
  dataDir: string;
  resourceDir: string | null;
  engineFound: boolean;
  enginePath: string | null;
  vlmConfigured: boolean;
}

export interface Setting {
  key: string;
  value: string;
}

/// 每首曲子的练习状态（跨会话恢复）
export interface PracticeState {
  speed: number;
  volume: number;
  loopEnabled: boolean;
  /// "page" | "horizontal"
  layout: string;
  scale: number;
  abStart: number | null;
  abEnd: number | null;
  metronomeEnabled: boolean;
  /// alphaTab 量程 0.0-3.0
  metronomeVolume: number;
  countInEnabled: boolean;
  /// 目标速度（BPM，练习爬梯的终点；null = 未设置）
  targetBpm: number | null;
  /// 自动速度爬梯：循环每过一遍按步进提速/回落
  ladderEnabled: boolean;
  /// 每遍步进（BPM，默认 2）
  ladderStep: number;
}

/// A-B 循环段落(命名保存,一键切换)
export interface AbSegment {
  id: string;
  scoreId: string;
  name: string;
  startTick: number;
  endTick: number;
  /// 该分段的目标速度（BPM；null = 未设置）
  targetBpm: number | null;
}

/// 小节标记（难点/备注/目标；每小节一条）
export interface BarMark {
  id: string;
  scoreId: string;
  /// 0-based 小节号
  barIndex: number;
  /// "hard" 难点 | "note" 备注 | "target" 目标
  kind: "hard" | "note" | "target";
  text: string;
  createdAt: string;
}

/// 练习打卡总览（每日目标 + 连续天数 + 今日推荐）
export interface PracticeGoals {
  /// 每日目标分钟
  goalMin: number;
  /// 今日已练秒数
  todaySeconds: number;
  /// 连续达标天数
  streak: number;
  suggestions: PracticeSuggestion[];
}

/// 练习推荐：daysSince/gapBpm 结构化理由字段（null = 从未练过 / 无差距）
export interface PracticeSuggestion {
  scoreId: string;
  title: string;
  daysSince: number | null;
  gapBpm: number | null;
}

/// 练习统计:每曲合计
export interface PracticeStatRow {
  scoreId: string;
  title: string;
  instrument: string;
  totalSeconds: number;
  sessions: number;
  lastPlayedAt: string;
}

/// 练习统计:按日合计
export interface DailyPractice {
  day: string;
  seconds: number;
}

/// 速度练习记录:一条带 BPM 的练习日志
export interface TempoRow {
  playedAt: string;
  bpm: number;
  seconds: number;
  /// 练的是哪个已保存分段（整曲练习为 null）
  segmentId: string | null;
}

/// 速度爬梯汇总:每曲已录到的最快 BPM + 目标
export interface TempoStatRow {
  scoreId: string;
  title: string;
  maxBpm: number;
  targetBpm: number | null;
}

/// MIDI note-on 事件（跟随练习模式）
export interface MidiNoteEvent {
  pitch: number;
  velocity: number;
  ts: number;
}

/// MIDI 连接状态事件（设备拔出/断电）
export interface MidiStatusEvent {
  connected: boolean;
  error: string | null;
}

/// AI 复核：一条 VLM 报告的差异（小节号/谱表/拍点定位 + 修改建议）
export interface ReviewDiff {
  /// 全曲绝对小节号（1 起）
  bar: number;
  /// 谱表号（1 起）
  staff: number | null;
  /// 该谱表内第几个记号（1 起）
  beat: number | null;
  /// pitch | duration | to_rest | to_note | delete | other
  kind: string;
  detail: string;
  from: string | null;
  expected: string | null;
}

export interface ReviewOutcome {
  diffs: ReviewDiff[];
  /// 谱文小节总数
  bars: number;
  /// 送审图块数
  chunks: number;
  /// 有差异的小节数
  barsWithDiffs: number;
  /// 非致命问题
  warnings: string[];
}

/// AI 复核进度事件（review://progress）
export interface ReviewProgressEvent {
  scoreId: string;
  done: number;
  total: number;
  message: string;
}

/// 原图↔数字谱对照：一个小节在原图上的像素矩形
export interface BarRect {
  bar: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BarPage {
  /// read_score_asset 可读的页面图路径（数据目录内）
  path: string;
  width: number;
  height: number;
  bars: BarRect[];
}

export interface BarMap {
  pages: BarPage[];
  warnings: string[];
}

/// 歌单
export interface Playlist {
  id: string;
  name: string;
  itemCount: number;
}

/// 歌单曲目
export interface PlaylistItem {
  id: string;
  position: number;
  score: Score;
}

/// 导入结果；duplicates = 内容哈希命中已有条目、待用户决定的文件
export interface ImportResult {
  imported: Score[];
  skipped: string[];
  duplicates: { path: string; existing: Score }[];
}

export const api = {
  pickImportFiles: () => invoke<string[]>("pick_import_files"),
  pickImportFolder: () => invoke<string | null>("pick_import_folder"),
  listFolderScores: (folder: string) => invoke<string[]>("list_folder_scores", { folder }),
  /// dupAction: "skip" 默认(命中去重的文件放进 duplicates 不导) | "keep" 保留两份 | "overwrite" 覆盖已有条目
  importFiles: (paths: string[], dupAction?: "skip" | "keep" | "overwrite") =>
    invoke<ImportResult>("import_files", { paths, dupAction: dupAction ?? null }),
  /// 合并导入；命中去重时 score 为 null、duplicateOf 给已有条目，dupAction "keep" 强导
  importMerged: (paths: string[], dupAction?: "skip" | "keep") =>
    invoke<{ score: Score | null; duplicateOf: Score | null }>("import_merged", {
      paths,
      dupAction: dupAction ?? null,
    }),
  /// 批量整理：标题/乐器留空不动，标签做并/减集
  batchUpdateScores: (
    ids: string[],
    fields: {
      title?: string;
      instrument?: string;
      addTags?: string[];
      removeTags?: string[];
    },
  ) =>
    invoke<void>("batch_update_scores", {
      ids,
      title: fields.title ?? null,
      instrument: fields.instrument ?? null,
      addTags: fields.addTags ?? null,
      removeTags: fields.removeTags ?? null,
    }),
  importClipboardImage: () => invoke<Score | null>("import_clipboard_image"),
  listScores: (query?: ScoreQuery) =>
    invoke<Score[]>("list_scores", { query: query ?? null }),
  getScore: (id: string) => invoke<Score | null>("get_score", { id }),
  updateScore: (
    id: string,
    title: string,
    composer?: string,
    instrument?: string,
    referenceUrl?: string,
  ) =>
    invoke<Score>("update_score", {
      id,
      title,
      composer: composer ?? null,
      instrument: instrument ?? null,
      referenceUrl: referenceUrl ?? null,
    }),
  deleteScore: (id: string) => invoke<void>("delete_score", { id }),
  openScoreAsset: (path: string) => invoke<void>("open_score_asset", { path }),
  exportPrintHtml: (scoreId: string, title: string, html: string) =>
    invoke<string>("export_print_html", { scoreId, title, html }),
  saveRecording: (scoreId: string, bytes: Uint8Array, ext: string) =>
    invoke<string>("save_recording", { scoreId, bytes: Array.from(bytes), ext }),
  listRecordings: (scoreId: string) => invoke<string[]>("list_recordings", { scoreId }),
  deleteRecording: (path: string) => invoke<void>("delete_recording", { path }),
  readScoreAsset: (path: string) => invoke<number[]>("read_score_asset", { path }),
  startRecognition: (scoreIds: string[]) =>
    invoke<Job[]>("start_recognition", { scoreIds }),
  cancelRecognition: (jobId: string) => invoke<void>("cancel_recognition", { jobId }),
  listJobs: (scoreId?: string) => invoke<Job[]>("list_jobs", { scoreId: scoreId ?? null }),
  readJobLog: (jobId: string) => invoke<string | null>("read_job_log", { jobId }),
  saveAlphaTex: (scoreId: string, content: string) =>
    invoke<Score>("save_alpha_tex", { scoreId, content }),
  saveScoreXml: (scoreId: string, content: string) =>
    invoke<Score>("save_score_xml", { scoreId, content }),
  reviewOmr: (scoreId: string, scoreXml: string) =>
    invoke<ReviewOutcome>("review_omr", { scoreId, scoreXml }),
  scoreBarMap: (scoreId: string, barCount: number, staves: number) =>
    invoke<BarMap>("score_bar_map", { scoreId, barCount, staves }),
  pickBackupTarget: () => invoke<string | null>("pick_backup_target"),
  pickBackupSource: () => invoke<string | null>("pick_backup_source"),
  exportBackup: (target: string) => invoke<void>("export_backup", { target }),
  importBackup: (source: string) => invoke<number>("import_backup", { source }),
  getSettings: () => invoke<Setting[]>("get_settings"),
  setSetting: (key: string, value: string) => invoke<void>("set_setting", { key, value }),
  getAppInfo: () => invoke<AppInfo>("get_app_info"),
  getPracticeState: (scoreId: string) =>
    invoke<PracticeState | null>("get_practice_state", { scoreId }),
  setPracticeState: (scoreId: string, practice: PracticeState) =>
    invoke<void>("set_practice_state", { scoreId, practice }),
  testVlmConnection: (apiBase: string, apiKey: string, model: string) =>
    invoke<string>("test_vlm_connection", { apiBase, apiKey, model }),
  fetchVlmModels: (apiBase: string, apiKey: string) =>
    invoke<string[]>("fetch_vlm_models", { apiBase, apiKey }),
  list_playlist_items: (playlistId: string) =>
    invoke<PlaylistItem[]>("list_playlist_items", { playlistId }),
  add_to_playlist: (playlistId: string, scoreId: string) =>
    invoke<void>("add_to_playlist", { playlistId, scoreId }),
  remove_from_playlist: (itemId: string) => invoke<void>("remove_from_playlist", { itemId }),
  create_playlist: (name: string) => invoke<Playlist>("create_playlist", { name }),
  delete_playlist: (id: string) => invoke<void>("delete_playlist", { id }),
  list_playlists: () => invoke<Playlist[]>("list_playlists"),
  set_score_tags: (id: string, tags: string[]) => invoke<void>("set_score_tags", { id, tags }),
  list_ab_segments: (scoreId: string) => invoke<AbSegment[]>("list_ab_segments", { scoreId }),
  save_ab_segment: (scoreId: string, name: string, startTick: number, endTick: number) =>
    invoke<AbSegment>("save_ab_segment", { scoreId, name, startTick, endTick }),
  delete_ab_segment: (id: string) => invoke<void>("delete_ab_segment", { id }),
  list_marks: (scoreId: string) => invoke<BarMark[]>("list_marks", { scoreId }),
  set_mark: (scoreId: string, barIndex: number, kind: BarMark["kind"], text: string) =>
    invoke<BarMark>("set_mark", { scoreId, barIndex, kind, text }),
  delete_mark: (id: string) => invoke<void>("delete_mark", { id }),
  scores_with_marks: () => invoke<string[]>("scores_with_marks"),
  add_practice_time: (scoreId: string, seconds: number, bpm?: number, segmentId?: string) =>
    invoke<void>("add_practice_time", {
      scoreId,
      seconds,
      bpm: bpm ?? null,
      segmentId: segmentId ?? null,
    }),
  list_practice_stats: () => invoke<PracticeStatRow[]>("list_practice_stats"),
  practice_daily: (days: number) => invoke<DailyPractice[]>("practice_daily", { days }),
  practice_goals: () => invoke<PracticeGoals>("practice_goals"),
  practice_tempo: (scoreId: string, days: number) =>
    invoke<TempoRow[]>("practice_tempo", { scoreId, days }),
  list_tempo_stats: () => invoke<TempoStatRow[]>("list_tempo_stats"),
  set_segment_target: (id: string, bpm: number | null) =>
    invoke<void>("set_segment_target", { id, bpm }),
  listMidiInputs: () => invoke<string[]>("list_midi_inputs"),
  startMidiListener: (device: string) =>
    invoke<void>("start_midi_listener", { device }),
  stopMidiListener: () => invoke<void>("stop_midi_listener"),
  pickSavePath: (fileName: string, ext: string) =>
    invoke<string | null>("pick_save_path", { fileName, ext }),
  writeExportBytes: (path: string, bytes: Uint8Array) =>
    invoke<void>("write_export_bytes", { path, bytes: Array.from(bytes) }),
  exportScoreSource: (id: string, target: string) =>
    invoke<void>("export_score_source", { id, target }),
};

export const events = {
  onOmrProgress: (cb: (e: OmrProgressEvent) => void): Promise<UnlistenFn> =>
    listen<OmrProgressEvent>("omr://progress", (ev) => cb(ev.payload)),
  onOmrDone: (cb: (e: OmrDoneEvent) => void): Promise<UnlistenFn> =>
    listen<OmrDoneEvent>("omr://done", (ev) => cb(ev.payload)),
  onMidiNote: (cb: (e: MidiNoteEvent) => void): Promise<UnlistenFn> =>
    listen<MidiNoteEvent>("midi://note", (ev) => cb(ev.payload)),
  onMidiStatus: (cb: (e: MidiStatusEvent) => void): Promise<UnlistenFn> =>
    listen<MidiStatusEvent>("midi://status", (ev) => cb(ev.payload)),
  onReviewProgress: (cb: (e: ReviewProgressEvent) => void): Promise<UnlistenFn> =>
    listen<ReviewProgressEvent>("review://progress", (ev) => cb(ev.payload)),
};

/// 把曲库内文件读成 Uint8Array（alphaTab 加载用）
export async function readAssetBytes(path: string): Promise<Uint8Array> {
  const bytes = await api.readScoreAsset(path);
  return new Uint8Array(bytes);
}

/// 把曲库内文件读成 Blob（封面/原图显示用）
export async function readAssetBlob(path: string, mime = "image/png"): Promise<Blob> {
  const bytes = await readAssetBytes(path);
  return new Blob([bytes as unknown as BlobPart], { type: mime });
}
