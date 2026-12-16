import { create } from "zustand";

/// 轻量双语:中文原文作 key,词典只管 zh→en;
/// 动态文案用 {n} 占位:t("已导入 {n} 个文件", { n: 3 })。
/// 语言状态在 zustand 里,订阅组件随切换自动重渲染。

export type Lang = "zh" | "en";

const EN: Record<string, string> = {
  // ---- 侧栏 / 全局 ----
  "曲库": "Library",
  "歌单": "Playlists",
  "统计": "Stats",
  "设置": "Settings",
  "扫描 · 识别 · 播放": "Scan · Recognize · Play",
  "快捷键（?）": "Shortcuts (?)",
  "OMR: Audiveris · 渲染播放: alphaTab": "OMR: Audiveris · Render/Play: alphaTab",
  "关闭提示": "Dismiss",
  "取消": "Cancel",
  "删除": "Delete",
  "保存": "Save",
  "加载中…": "Loading…",
  "导入中…": "Importing…",
  "确认": "Confirm",
  "关闭": "Close",
  "重试": "Retry",

  // ---- 曲库 ----
  "共 {n} 册": "{n} scores",
  "{a} / {b} 册": "{a} / {b}",
  "搜索标题 / 作曲者…": "Search title / composer…",
  "搜索标题或作曲者": "Search title or composer",
  "全部乐器": "All instruments",
  "钢琴": "Piano",
  "吉他": "Guitar",
  "其他": "Other",
  "全部状态": "All statuses",
  "待识别": "Imported",
  "识别中": "Recognizing",
  "可播放": "Playable",
  "识别失败": "Failed",
  "排序：添加顺序": "Sort: date added",
  "排序：标题": "Sort: title",
  "队列": "Queue",
  "批量管理": "Batch",
  "已选 {n}": "{n} selected",
  "全选": "Select all",
  "识别所选": "Recognize selected",
  "删除所选": "Delete selected",
  "导入文件夹": "Import folder",
  "导入乐谱": "Import scores",
  "粘贴导入": "Paste import",
  "把剪贴板里的截图 / 图片直接导入（⌘V）": "Import a screenshot/image from clipboard (⌘V)",
  "松开以导入乐谱": "Drop to import",
  "曲库还是空的": "Your library is empty",
  "把 PDF / PNG / MusicXML / Guitar Pro 文件拖进来、⌘V 粘贴截图，或":
    "Drop PDF / PNG / MusicXML / Guitar Pro files, paste a screenshot with ⌘V, or",
  "没有匹配的曲谱": "No matching scores",
  "清除筛选": "Clear filters",
  "识别": "Recognize",
  "选择": "Select",
  "取消选择 {t}": "Deselect {t}",
  "选择 {t}": "Select {t}",
  "检测到 {n} 个乐谱文件": "{n} score files found",
  "合并为一首曲子": "Merge into one score",
  "多张图片按文件名顺序拼接成连续谱面，一次识别（适合分页扫描的同一首）":
    "Stitch multiple images into one continuous score, recognized in one pass (for multi-page scans of the same piece)",
  "删除曲谱": "Delete score",
  "删除所选曲谱": "Delete selected scores",
  "将永久删除所选的 {n} 个曲谱，文件将一并删除。删除后 30 秒内可撤销。":
    "Permanently deletes {n} selected scores and their files. Undo available for 30 seconds.",
  "将永久删除「{t}」，文件将一并删除。删除后 30 秒内可撤销。":
    "Permanently deletes “{t}” and its files. Undo available for 30 seconds.",
  "已删除 {t}": "Deleted {t}",
  "撤销": "Undo",
  "正在删除，无法撤销": "Deletion in progress, cannot undo",
  "已撤销删除": "Delete undone",
  "已导入 {n} 个文件{skip}": "Imported {n} file(s){skip}",
  "，跳过 {n} 个：{names}{more}": ", skipped {n}: {names}{more}",
  "等": " etc.",
  "导入失败：{e}": "Import failed: {e}",
  "已合并导入为一首曲子（待识别）": "Merged into one score (pending recognition)",
  "合并导入失败：{e}": "Merge import failed: {e}",
  "文件夹里没有找到乐谱图片 / PDF": "No score images / PDF found in that folder",
  "剪贴板里没有图片": "No image in clipboard",
  "已导入剪贴板图片「{t}」（待识别）": "Imported clipboard image “{t}” (pending recognition)",

  // ---- 详情 / 播放 ----
  "← 曲库": "← Library",
  "标题": "Title",
  "作曲者": "Composer",
  "标签（顿号分隔）": "Tags (、-separated)",
  "参考链接（YouTube/B站）": "Reference link (YouTube/Bilibili)",
  "参考链接": "Reference link",
  "当前": "Now",
  "目标": "Target",
  "目标速度（BPM）": "Target tempo (BPM)",
  "分段目标速度（BPM）": "Segment target tempo (BPM)",
  "未设置": "Not set",
  "已到目标速度 🎯": "Target tempo reached 🎯",
  "距目标还差 {n} BPM": "{n} BPM to go",
  "最快 {n} BPM": "Fastest {n} BPM",
  "速度爬梯": "Tempo ladder",
  "目标 {n} BPM": "Target {n} BPM",
  "还没有速度记录——播放时会自动记录当前有效 BPM,也可在速度面板里设目标。":
    "No tempo history yet — playback logs your effective BPM automatically; set a target in the speed panel.",
  // ---- 音符修正 ----
  "修正音符": "Fix notes",
  "退出修正": "Exit fix mode",
  "保存修正": "Save fixes",
  "保存中…": "Saving…",
  "小节 {n}": "Bar {n}",
  "休止符": "Rest",
  "降半音": "Down a semitone",
  "升半音": "Up a semitone",
  "降八度": "Down an octave",
  "升八度": "Up an octave",
  "改时值（再点同档位切附点）": "Change duration (tap same slot to toggle dot)",
  "音符转休止符": "Turn note into rest",
  "转休止": "→ Rest",
  "休止符转音符(默认取前一个音的音高)": "Turn rest into note (defaults to previous pitch)",
  "转音符": "→ Note",
  "删除音符": "Delete note",
  "点击谱面音符开始修正 · 保存后播放才会反映修改":
    "Click a note on the sheet to start fixing · playback reflects changes after saving",
  "修正模式:点击谱面上的音符进行修改": "Fix mode: click notes on the sheet to edit them",
  "修正模式:{n} 个小节结构复杂,不可编辑,其余小节点击音符即可修正":
    "Fix mode: {n} bars have complex structure and stay read-only; other bars are editable",
  "该小节结构复杂,暂不支持修正": "This bar has complex structure and cannot be fixed yet",
  "这个音符不能改音高": "This note's pitch cannot be changed",
  "这个音符不能改时值(三连音/装饰音暂不支持)":
    "This note's duration cannot be changed (tuplets/grace notes unsupported)",
  "这个音符不能删除": "This note cannot be deleted",
  "这个拍点不能转换休止符": "This beat cannot be turned into a rest",
  "无法解析 MusicXML,不能进入修正模式": "Cannot parse MusicXML — fix mode unavailable",
  "保存被拦截": "Save blocked",
  "保存失败": "Save failed",
  "修正已保存,谱面已刷新": "Fixes saved — sheet reloaded",
  "撤销 (Ctrl+Z)": "Undo (Ctrl+Z)",
  "放弃未保存的修正？": "Discard unsaved fixes?",
  "音符修正尚未保存，退出后将丢失。": "Unsaved note fixes will be lost when you exit.",
  "该曲谱包含手动修正过的音符，重新识别将覆盖修正结果。原扫描图保留。":
    "This score contains manually fixed notes; re-recognition will overwrite them. The original scan is kept.",
  // ---- 跟随练习 ----
  "跟随练习（MIDI 弹到哪谱子跟到哪）": "Follow mode (score tracks your MIDI playing)",
  "跟随练习": "Follow mode",
  "跟随": "Follow",
  "MIDI 输入": "MIDI input",
  "重新扫描设备": "Rescan devices",
  "跟随范围": "Follow range",
  "全部谱表": "All staves",
  "谱表 {n}": "Staff {n}",
  "匹配严格度": "Match strictness",
  "宽松（手分离/常弹错）": "Loose (hands-separate / frequent errors)",
  "严格（双手齐弹较熟练）": "Strict (both hands, fairly fluent)",
  "开启后监听 MIDI 输入,弹到哪谱子跟到哪":
    "Turn on to listen to MIDI input — the score follows your playing",
  "跟随中 · 小节 {n}": "Following · bar {n}",
  "漂移了——点谱面任意音符重新对齐": "Drifted — click any note on the sheet to re-align",
  "全曲弹完 🎉": "Whole song played 🎉",
  "等待弹奏…": "Waiting for you to play…",
  "蓝牙键盘请先在系统「音频 MIDI 设置」里完成配对":
    "Pair your Bluetooth keyboard in Audio MIDI Setup first",
  "这首谱没有可跟随的音符": "This score has no notes to follow",
  "没有找到 MIDI 输入设备——请确认键盘已连接或配对":
    "No MIDI input found — make sure the keyboard is connected or paired",
  "MIDI 设备已断开，跟随暂停": "MIDI device disconnected — follow paused",
  "编辑信息": "Edit info",
  "暂停": "Pause",
  "播放": "Play",
  "停止": "Stop",
  "循环播放": "Loop",
  "循环播放开 / 关（详情页）": "Loop on/off (score page)",
  "标记 A 点": "Mark point A",
  "标记 B 点": "Mark point B",
  "清除 A-B 循环": "Clear A-B loop",
  "A-B 循环：播放到目标位置时依次按下 A、B":
    "A-B loop: while playing, press A then B at the target positions",
  "播放进度": "Playback position",
  "循环段落": "Saved segments",
  "给这段起个名…": "Name this segment…",
  "框好 A-B 后,在这里命名保存成循环段落。":
    "Set an A-B range, then name and save it as a loop segment here.",
  "还没有保存的段落。": "No saved segments yet.",
  "删除段落 {t}": "Delete segment {t}",
  "节拍器": "Metronome",
  "节拍音量": "Click volume",
  "预备拍": "Count-in",
  "开始播放前先给一小节预备拍": "Give one bar of count-in before playback",
  "开始识别": "Start recognition",
  "重新识别": "Re-recognize",
  "识别中…": "Recognizing…",
  "正在识别，进度 {p}%": "Recognizing… {p}%",
  "取消识别": "Cancel recognition",
  "这份谱还没有识别，点击上方「开始识别」":
    "Not recognized yet — click “Start recognition” above",
  "原图": "Original",
  "对照原图": "Show original",
  "隐藏原图对照": "Hide original",
  "导出": "Export",
  "导出 MIDI": "Export MIDI",
  "导出音频 (WAV)": "Export audio (WAV)",
  "导出音频 (MP3)": "Export audio (MP3)",
  "渲染音频中": "Rendering audio",
  "MP3 编码中": "Encoding MP3",
  "音频已导出": "Audio exported",
  "音频导出失败": "Audio export failed",
  "音频导出失败：没有渲染出任何采样": "Audio export failed: no samples were rendered",
  "伴奏": "Accompaniment",
  "伴奏（鼓+贝斯+和弦垫）": "Accompaniment (drums + bass + chord pad)",
  "伴奏音量": "Accompaniment volume",
  "伴奏开启失败：谱面还没准备好": "Cannot enable accompaniment: score is not ready",
  "鼓 · 贝斯 · 和弦垫": "Drums · Bass · Chord pad",
  "导出 MusicXML": "Export MusicXML",
  "导出 alphaTex": "Export alphaTex",
  "导出 Guitar Pro 文件": "Export Guitar Pro file",
  "导出打印页": "Print sheet",
  "更多操作": "More actions",
  "缩小": "Zoom out",
  "放大": "Zoom in",
  "切换滚动方向": "Toggle scroll direction",
  "横向": "Horizontal",
  "分页": "Paged",
  "速度": "Speed",
  "音量": "Volume",
  "节拍器音量": "Metronome volume",
  "移调": "Transpose",
  "移调(半音)": "Transpose (semitones)",
  "只影响播放声音，谱面不变；打击乐不动":
    "Changes playback pitch only; notation unchanged; drums untouched",
  "移调（点击归零）": "Transpose (click to reset)",
  "播放速度": "Playback speed",
  "播放速度（点击回到 1x）": "Playback speed (click for 1x)",
  "开始录音": "Start recording",
  "停止录音": "Stop recording",
  "录音(跟着谱子演奏,录下来回放对比)":
    "Record yourself playing along, then compare on playback",
  "我的录音": "My recordings",
  "回放": "Play back",
  "删除录音": "Delete recording",
  "还没有录音——按下 REC 跟着谱子演奏试试。":
    "No recordings yet — hit REC and play along.",
  "轨道": "Track",
  "静音轨道 {t}": "Mute track {t}",
  "取消静音轨道 {t}": "Unmute track {t}",
  "乐谱文件读取失败": "Failed to read the score file",
  "原图对照": "Original overlay",
  "第 {a} / {b} 页": "Page {a} / {b}",
  "上一页": "Previous page",
  "下一页": "Next page",
  "原始扫描图": "Original scan",
  "点击谱面定位小节": "Click to locate a bar",
  "点击谱面自动定位小节": "Click the scan to locate a bar",
  "这张图没分析出谱线系统,无法点击定位":
    "No staff systems detected in this image; click-to-locate unavailable",

  // ---- 校对编辑器 ----
  "校对编辑器 — 原图对照 · alphaTex": "Proofread — original · alphaTex",
  "滚动同步": "Scroll sync",
  "关闭校对编辑器": "Close proofreader",
  "alphaTex · 共 {n} 小节": "alphaTex · {n} bars",
  "光标在第 {n} 小节": "Caret at bar {n}",
  "跳转到小节": "Go to bar",
  "小节": "Bars",
  "跳转": "Go",
  "品.弦（5.4 = 4弦5品）· :4/:8/:16 时值 · r 休止 · x.弦 闷音 · {h}{p}{s} 击勾滑 · | 分小节":
    "string.fret (5.4 = 4th string, 5th fret) · :4/:8/:16 durations · r rest · x.弦 mute · {h}{p}{s} hammer/pull/slide · | bar",
  "有未保存的修改": "Unsaved changes",
  "放弃未保存的修改？": "Discard unsaved changes?",
  "校对编辑器的修改尚未保存，关闭后将丢失。":
    "Proofreader changes are unsaved and will be lost.",
  "放弃修改": "Discard",
  "保存并刷新": "Save & reload",
  "已保存": "Saved",
  "保存失败：{e}": "Save failed: {e}",
  "识别引擎日志": "Engine log",
  "关闭日志": "Close log",
  "（该任务无日志记录）": "(no log for this job)",

  // ---- 练习统计 ----
  "练习统计": "Practice stats",
  "近 7 天": "Last 7 days",
  "共 {t}": "Total {t}",
  "小时": "h",
  "分钟": "min",
  "秒": "s",
  "每曲合计": "Per score",
  "次": "sessions",
  "最近 {d}": "last {d}",
  "还没有练习记录——打开一首曲子播放就会开始累计。":
    "No practice logged yet — play a score and it starts tracking.",

  // ---- 歌单 ----
  "新歌单名称": "New playlist name",
  "新建": "New",
  "连播": "Play through",
  "从歌单移除 {t}": "Remove {t} from playlist",
  "移出歌单": "Remove",
  "删除歌单 {t}": "Delete playlist {t}",
  "删除歌单": "Delete playlist",
  "将删除歌单「{t}」。歌单里的曲谱不受影响。":
    "Deletes playlist “{t}”. Scores are not affected.",
  "已创建歌单「{t}」": "Created playlist “{t}”",
  "已删除歌单(曲目不受影响)": "Playlist deleted (scores unaffected)",
  "已加入歌单「{t}」": "Added to playlist “{t}”",
  "加入歌单 · {t}": "Add to playlist · {t}",
  "左侧选一个歌单,或新建一个。": "Pick a playlist on the left, or create one.",
  "歌单是空的——在曲库卡片或详情页「⋯」里选「加入歌单」。":
    "Empty playlist — use “Add to playlist” from a score card or the ⋯ menu.",
  "佚名": "Unknown",

  // ---- 设置 ----
  "识别引擎 (Audiveris)": "Recognition engine (Audiveris)",
  "留空则自动探测：打包内置 → /Applications/Audiveris.app → 环境变量 AUDIVERIS_CMD。可指定启动器路径（如 /Applications/Audiveris.app/Contents/MacOS/Audiveris）。":
    "Leave empty to auto-detect: bundled → /Applications/Audiveris.app → env AUDIVERIS_CMD. Or set the launcher path.",
  "自动探测": "Auto-detect",
  "当前状态：": "Status: ",
  "已找到 ✓ {p}": "Found ✓ {p}",
  "未找到 ✗（请安装 Audiveris 或填写路径）": "Not found ✗ (install Audiveris or set the path)",
  "检测中…": "Detecting…",
  "AI 六线谱识别（实验性）": "AI tab transcription (experimental)",
  "· 已配置 ✓": "· configured ✓",
  "· 未配置": "· not configured",
  "开源 OMR 无法识别六线谱。配置视觉大模型后，检测到六线谱输入时自动改用 AI 转录（需联网，按调用量计费）。兼容 OpenAI chat/completions 协议。":
    "Open-source OMR cannot read tablature. Configure a vision model and tablature input is transcribed by AI instead (online, pay per call). Works with any OpenAI-compatible chat/completions endpoint.",
  "选择服务商（自动填接口地址）": "Pick provider (fills the API base)",
  "接口地址 (API Base)": "API base",
  "获取模型列表": "Fetch models",
  "推理模式": "Reasoning mode",
  "允许推理（更准，更慢更贵）": "Reasoning on (better, slower, pricier)",
  "关闭推理（更快更省）": "Reasoning off (faster, cheaper)",
  "长输出预算已自动配置，无需手动调整": "Output budget is configured automatically",
  "测试连接": "Test connection",
  "清除已保存的 Key": "Clear saved API key",
  "模型": "Model",
  "模型名称": "Model name",
  "展开模型列表": "Expand model list",
  "列表为空——先点「获取模型列表」，或直接手动输入":
    "Empty — fetch models first, or type one manually",
  "数据目录": "Data directory",
  "曲库数据库与乐谱文件存放位置": "Where the library database and score files live",
  "识别参数": "Recognition parameters",
  "低分辨率图片自动放大的目标宽度（谱线间距越大约识别越稳，默认 2400px）；Audiveris 附加命令行参数（留空即可）。":
    "Target width for upscaling low-res images (wider staff spacing is more stable; default 2400px); extra Audiveris CLI arguments (leave empty).",
  "放大宽度": "Upscale width",
  "附加参数": "Extra arguments",
  "留空": "empty",
  "备份与恢复": "Backup & restore",
  "备份包含曲库数据库与全部乐谱文件。恢复会覆盖现有数据，完成后需重启应用。":
    "Backups include the library database and all score files. Restoring overwrites data and requires an app restart.",
  "导出备份…": "Export backup…",
  "从备份恢复…": "Restore backup…",
  "从备份恢复": "Restore backup",
  "恢复备份将覆盖当前全部曲库数据（数据库与乐谱文件），且完成后需重启应用生效。":
    "Restoring overwrites ALL library data (database and files), effective after an app restart.",
  "覆盖恢复": "Overwrite & restore",
  "关于": "About",
  "本项目以 MIT 许可发布": "Released under the MIT license",
  "（AGPL-3.0，独立进程调用）": "(AGPL-3.0, invoked as a separate process)",
  "（MIT）": "(MIT)",
  "音源 GeneralUser GS（S. Christian Collins，免费分发）· SONiVOX EAS（Apache-2.0）":
    "Soundfont GeneralUser GS (S. Christian Collins, freely distributable) · SONiVOX EAS (Apache-2.0)",
  "语言": "Language",
  "跟随系统": "System",
  "中文": "中文",
  "English": "English",

  // ---- 详情补充 ----
  "收起对照": "Hide overlay",
  "使用默认程序打开": "Open with default app",
  "新窗口打开": "Open in new window",
  "在独立窗口中打开原稿，可切换亮暗色": "Open the original in a separate window, switchable light/dark",
  "原稿": "Original",
  "原稿读取失败": "Failed to read the original",
  "曲谱不存在": "Score not found",
  "没有原稿文件": "No original file",
  "该格式无法在窗口内预览": "This format cannot be previewed in the window",
  "加载原稿…": "Loading original…",
  "原图选项": "Original options",
  "日志": "Log",
  "找 Guitar Pro 版本 ↗": "Find Guitar Pro version ↗",
  "未知错误": "unknown error",
  "切换到日间看谱": "Switch to day view",
  "切换到夜间看谱": "Switch to night view",
  "夜间看谱": "Night view",
  "日间": "Day",
  "夜间": "Night",
  "识别中… {p}% {msg}": "Recognizing… {p}% {msg}",
  "识别失败：{e}": "Recognition failed: {e}",
  "待识别：导入的扫描件尚未进行光学识别":
    "Imported: the scan has not been recognized yet",
  "覆盖并重识": "Overwrite & re-recognize",
  "当前谱文包含已保存的校对内容，重新识别将用新的识别结果覆盖它。原扫描图保留。":
    "The score already has proofread content. Re-recognizing overwrites it with fresh output. The original scan is kept.",
  "将永久删除「{t}」及其全部文件。删除后 30 秒内可在曲库撤销。":
    "Permanently deletes “{t}” and all its files. Undo available for 30 seconds in the library.",
  "打印版已在浏览器打开,⌘P 即可打印":
    "Print sheet opened in your browser — press ⌘P to print",
  "谱面还没渲染完成,稍后再试": "Score not rendered yet — try again shortly",
  "主音量": "Master volume",
  "录音保存失败：{e}": "Failed to save recording: {e}",
  "无法开始录音：{e}": "Cannot start recording: {e}",
  "回放失败：{e}": "Playback failed: {e}",
  "加载乐谱…": "Loading score…",
  "队列 {n}": "Queue {n}",
  "谱架还是空的": "The stand is empty",
  "导入": "Import",
  "删除段落": "Delete segment",
  "段落名称": "Segment name",

  "UI 语言:跟随系统 / 中文 / English": "UI language: system / 中文 / English",
  "已恢复 {n} 个文件，请重启应用生效": "Restored {n} files — restart the app to apply",
  "已导出备份": "Backup exported",
  "已清除保存的 API Key": "Saved API key cleared",
  "获取模型列表中…": "Fetching models…",
  "获取到 {n} 个模型，点模型框右侧箭头选择": "Got {n} models — pick one from the arrow menu",
  "该平台不支持列表接口（{e}…），可手动输入模型名":
    "This provider has no list endpoint ({e}…) — type the model name manually",
  "测试中…": "Testing…",
  "失败：{e}": "Failed: {e}",
  "收起 AI 六线谱识别设置": "Collapse AI tab settings",
  "展开 AI 六线谱识别设置": "Expand AI tab settings",

  // ---- 快捷键 ----
  "快捷键": "Shortcuts",
  "播放 / 暂停（曲谱详情页）": "Play / pause (score page)",
  "快退 / 快进 5 秒": "Seek −5s / +5s",
  "节拍器开 / 关（详情页）": "Metronome on/off (score page)",
  "跳到第 n 小节（详情页）": "Jump to bar n (score page)",
  "横向滚动谱面": "Scroll the score horizontally",
  "关闭弹窗 · 退出编辑 · 逐层退出": "Close dialog · exit edit · step back",
  "保存元数据（编辑态）": "Save metadata (while editing)",
  "聚焦曲库搜索": "Focus library search",
  "粘贴剪贴板图片导入（曲库页）": "Paste image import (library)",
  "范围多选曲谱": "Range-select scores",
  "打开本说明": "Open this help",
  "快捷键在对应页面生效；输入框内输入时不响应。A-B 循环：播放到目标位置时依次按播放条上的 A、B。":
    "Shortcuts apply on their pages; typing in inputs bypasses them. A-B loop: press A then B on the player at the target positions.",

  // ── AI 复核（OMR review）──
  "AI 复核": "AI review",
  "让 AI 对照原图复核识别结果": "Let AI review the OMR result against the original",
  "让 AI 对照原始扫描图逐小节复核识别结果，产出差异建议，确认后逐条应用到谱面。需要先配置 VLM 接口（与 AI 六线谱识别共用设置）。":
    "Let AI compare the original scan bar by bar and suggest corrections; apply them one by one after review. Requires the VLM endpoint (shared with AI tablature transcription).",
  "准备复核…": "Preparing review…",
  "复核中…": "Reviewing…",
  "复核失败": "Review failed",
  "复核完成：未发现差异": "Review complete: no differences found",
  "未发现差异（覆盖 {b} 个小节，{c} 个图块）":
    "No differences found ({b} bars covered, {c} image chunks)",
  "共 {n} 处差异（覆盖 {b} 个小节，{c} 个图块）":
    "{n} differences ({b} bars covered, {c} image chunks)",
  " · 分析中…": " · analyzing…",
  " · 点击可定位小节": " · click to locate bar",
  "{n} 条提示": "{n} hints",
  "应用": "Apply",
  "全部应用": "Apply all",
  "已应用": "Applied",
  "已应用 {n} 处": "{n} applied",
  "保存修改": "Save changes",
  "复核修改已保存，谱面已刷新": "Review changes saved; score reloaded",
  "放弃未保存的复核修改？": "Discard unsaved review changes?",
  "已应用的复核修改尚未保存，关闭后将丢失。":
    "Applied review changes are unsaved and will be lost on close.",
  "请先保存或放弃 AI 复核的修改，再进入修正模式":
    "Save or discard AI review changes before entering edit mode",
  "请先退出修正模式再跑 AI 复核": "Exit edit mode before running AI review",
  "重新复核": "Re-run review",
  "开始复核": "Start review",
  "无原图": "No original image",
  "无法解析 MusicXML，不能复核": "Cannot parse MusicXML; review unavailable",
  "音高": "Pitch",
  "时值": "Duration",
  "多余音符": "Extra note",
  "谱表": "Staff",

  // ── 原图对照同步面板 ──
  "小节定位不可用": "Bar locating unavailable",
  "分析谱面版面…": "Analyzing sheet layout…",
  "原图第 {n} 页": "Original page {n}",
  "反色": "Invert",
  "反色显示扫描件（夜读时黑纸白墨）": "Invert the scan (white ink on dark paper for night reading)",
  "用系统默认程序打开扫描件，可自由缩放、翻页、打印":
    "Open the scan in the default viewer for free zooming, paging and printing",
  "标签": "Tag",

  // ── 导入去重 / 批量整理 ──
  "发现 {n} 个重复文件": "{n} duplicate files found",
  "内容与曲库已有条目相同（按文件内容比对）。覆盖会替换该条目的原文件并回到待识别，练习记录保留。":
    "Identical content to existing entries (matched by file content). Overwrite replaces the entry's file and resets it to pending recognition; practice records are kept.",
  "同": "same as",
  "跳过": "Skip",
  "保留两份": "Keep both",
  "覆盖": "Overwrite",
  "确定": "OK",
  "仍要导入": "Import anyway",
  "与已有条目「{t}」内容相同，未导入": "Identical to existing \"{t}\"; not imported",
  "批量编辑": "Batch edit",
  "批量编辑 {n} 个曲谱": "Batch edit {n} scores",
  "统一标题（留空不改）": "Set title for all (blank = unchanged)",
  "乐器": "Instrument",
  "（不修改）": "(unchanged)",
  "加标签（多个用逗号分隔）": "Add tags (comma-separated)",
  "例如：练习曲, 难点": "e.g. etude, hard",
  "移除标签（多个用逗号分隔）": "Remove tags (comma-separated)",
  "已批量更新所选曲谱": "Selected scores updated",
  "批量更新失败：{e}": "Batch update failed: {e}",

  // ── 自动速度爬梯 ──
  "自动爬梯": "Auto tempo ladder",
  "BPM/遍": "BPM/pass",
  "每遍步进（BPM）": "Step per pass (BPM)",
  "循环每过一遍自动提速；开启循环（L）后生效，弹错点「本遍失误」回落":
    "Speeds up on every loop pass; enable looping (L) to activate. Tap \"miss\" on a bad pass to step back.",
  "爬梯已开，开启循环（L / A-B 段）后每过一遍生效":
    "Ladder on — enable looping (L / A-B segment) for passes to count",
  "失误": "Miss",
  "本遍弹错了，下一遍开始时回落步进": "Messed up this pass — steps down on the next pass",
  "已记：本遍失误，过遍时回落": "Marked: missed this pass, stepping down at wrap",
  "本遍失误，回到 {n} BPM": "Missed — back to {n} BPM",
  "本遍通过，提速到 {n} BPM": "Pass — up to {n} BPM",
  "达到目标速度 {n} BPM 🎯": "Target reached: {n} BPM 🎯",
  "停止回放": "Stop playback",
  "等我弹": "Wait for me",
  "等弹": "Wait",
  "等我弹（播放到每小节停下，弹对才继续，需 MIDI 输入）":
    "Wait for me (pauses at each bar until you play it right — needs MIDI input)",
  "等我弹已开：播放到每小节会停下，弹对再继续":
    "Wait mode on: playback pauses at each bar until you play it right",
  "等弹 {got}/{need}": "Waiting {got}/{need}",
  "小节 {n} 一直没弹出来": "Bar {n} still not played",
  "继续等": "Keep waiting",
  "降速 10% 继续": "10% slower, continue",
  "跳过，继续播放": "Skip, keep playing",
  "批注": "Marks",
  "小节批注：点谱面打标记（难点/备注/目标）":
    "Bar marks: click the score to tag bars (hard / note / target)",
  "请先退出修正模式再批注": "Exit note-edit mode before marking",
  "{n} 条": "{n} items",
  "只练标记段": "Loop marked bars",
  "标记类型": "Mark type",
  "难点": "Hard",
  "备注": "Note",
  "写点什么（如「左手难点」「这里换弦」）":
    "Write something (e.g. “LH is tricky”, “shift strings here”)",
  "批注内容": "Mark text",
  "删除标记": "Delete mark",
  "点谱面任意小节打标记；标过的小节左上角有金标":
    "Click any bar on the score to mark it; marked bars get a gold badge at top-left",
  "还没有标记": "No marks yet",
  "还没有标记——先点谱面小节打标": "No marks yet — click a bar on the score first",
  "跳到该小节": "Jump to this bar",
  "已循环标记段：第 {a}–{b} 小节": "Looping marked range: bars {a}–{b}",
  "小节刻度未就绪": "Bar ticks not ready yet",
  "只看有小节批注的曲子": "Only show scores with bar marks",
  "有标记": "Marked",
  "今日打卡": "Today",
  "连续 {n} 天": "{n}-day streak",
  "每日目标": "Daily goal",
  "每日目标分钟": "Daily goal (minutes)",
  "点击修改每日目标": "Click to change the daily goal",
  "目标 {n} 分钟/天": "Goal {n} min/day",
  "今天已练 {a} / {b} 分钟": "Practiced {a} / {b} min today",
  "今天已练 {a} 分钟": "Practiced {a} min today",
  "今天该练哪首": "What to practice today",
  "还没有可弹的曲子": "No playable scores yet",
  "还没练过": "Never practiced",
  "今天练过了": "Practiced today",
  "{n} 天没练了": "{n} days since last practice",
  "距目标 BPM 还差 {n}": "{n} BPM to target",
};

interface LangState {
  lang: Lang;
  setLang: (l: Lang) => void;
  initFromSystem: () => void;
}

function detectLang(): Lang {
  return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export const useLang = create<LangState>((set) => ({
  "lang": "zh",
  setLang: (l) => set({ lang: l }),
  initFromSystem: () => set({ lang: detectLang() }),
}));

export interface TParams {
  [k: string]: string | number;
}

/// 翻译:zh 原文作 key;lang=zh 直接返回原文(占位符仍要替换)
export function translate(lang: Lang, key: string, params?: TParams): string {
  let out = lang === "en" ? (EN[key] ?? key) : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.split(`{${k}}`).join(String(v));
    }
  }
  return out;
}

/// 组件里用 useT() 拿到绑定当前语言的 t(语言切换时自动重渲染)
export function useT() {
  const lang = useLang((s) => s.lang);
  return (key: string, params?: TParams) => translate(lang, key, params);
}
