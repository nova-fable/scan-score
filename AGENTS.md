# AGENTS.md — ScanScore 开发注意事项

给 AI 编码代理 / 新成员的项目须知。全部来自本仓库实际踩过的坑，按模块整理。

## 项目速览

- Tauri 2 + React 19 + TS + Tailwind 4；Rust 侧模块见 `src-tauri/src/`（db/omr/vlm/import/mxl/pdf/tabdetect/backup）
- 常用命令：`npm run dev:app`（完整应用）、`npm run dev`（仅 Vite，浏览器预览，后端 API 不可用）、`cargo test`（在 src-tauri 下，12 个单测）、`cargo test --test omr_pipeline -- --ignored`（需本机装 Audiveris）
- 用户数据：`~/Library/Application Support/com.dsjerry.scan-score/`（library.db + scores/<id>/ + covers/），与 dev/release 共用
- 测试样例在 `samples/`（来自 Audiveris 官方仓库）；Audiveris 装在 `/Applications/Audiveris.app`

## 应用图标

- 图标源文件是 `public/app-icon.png`（1024×1024 RGBA PNG），侧栏和网页 favicon 共用它；参考 JPG 的圆角外黑底已移除，替换素材时必须保留真正的透明通道，不能只把黑底改成白底
- 修改后运行 `npm run icons`，通过 Tauri CLI 重新生成 `src-tauri/icons/` 中的 PNG、ICNS、ICO 和移动端资源；不要再用旧的 `src-tauri/examples/gen_icon.rs` 像素生成器
- 图标自带透明边距和圆角底板，应用内显示时不要再加背景或额外圆角裁切
- `tauri::generate_context!()` 在 macOS 开发模式下会将 ICNS 嵌入二进制，但不会自动监听原始图标文件；`build.rs` 必须保留 `cargo:rerun-if-changed=icons`，否则只改图标后 Cargo 会复用嵌着旧图标的程序，重启 `dev:app` 也不会更新

## alphaTab（渲染/播放）

- **包名是 `@coderline/alphatab`**——npm 上的 `alphatab` 不存在（404）
- **字体缺失 = 静默不渲染**：Bravura 找不到时只有控制台一行 `[AlphaTab][Font] Loading Failed, rendering cannot start`，API 不报错、无 SVG 输出——症状是**谱面空白但播放有声音**（播放不需要字体）
- **字体目录必须在 `Settings` 上显式设置**：`alphaTab` 的 `Environment.fontDirectory` 是**模块求值时的静态字段**（`Settings` 构造函数把它抄进 `core.fontDirectory`），而 `window.ALPHATAB_FONT` 只有在「alphaTab 模块求值之前」设好才会被读到。`ScoreViewer` 里 `import` 早于任何赋值，所以老写法 `window.ALPHATAB_FONT = "/font/"` 等于没设：
  - dev：脚本在 `/node_modules/@coderline/alphatab/dist/` → 字体目录 `…/dist/font/` **存在** → 看起来一切正常
  - 打包后：脚本在 `/assets/` → 字体目录 `/assets/font/` → **404** → 谱面空白（实测 `svgs=0 paths=0`）
  - 正确做法：`settings.core.fontDirectory = "/font/"`（会随 core settings 传给渲染 worker），`index.html` 里再补一个模块前的 `window.ALPHATAB_FONT` 兜住 `Environment` 的求值时机。字体文件在 `public/font/`（打包后 `dist/font/`）
- Vite 集成用官方插件 `@coderline/alphatab-vite`（devDep），自动处理 worker/worklet/字体
- **类型是 UMD 全局声明 + 命名空间导出**：`Track`/`Score` 在 `model` 命名空间，`PlayerState` 在 `synth`，`MidiFile/MidiFileGenerator/AlphaSynthMidiFileHandler` 在 `midi`；裸 `import { Track }` 会 TS2459。`LayoutMode`/`Settings`/`DisplaySettings` 是根导出
- 播放控制：seek 用 `api.player.tickPosition`（getter+setter，tick 单位）；A-B 循环 `api.player.playbackRange = { startTick, endTick }` + `isLooping`；变速/音量都在 `api.player.*`（api 上的同名属性是只读 getter）
- `playerPositionChanged` 事件同时给 ms（`currentTime`/`endTime`）和 tick，进度条用 ms、seek 用 tick
- `changeTrackMute(tracks: Track[], mute)` 接收**数组**；`display.scale` 是缩放（没有 zoom 字段）；改显示设置后要 `api.updateSettings(); api.render();`
- 音源：`public/soundfont/GeneralUser.sf2`（31MB，比默认 sonivox 好很多）；sonivox 保留作对比
- **谱面颜色只能走 `settings.fillFromJson({ display: { resources: {...} } })`**：`Color` 类没有从 ESM 包导出（`import { Color }` 是 undefined），但 `fillFromJson` 接受 `#RRGGBB`/`rgba()` 字符串且是**部分合并**——只覆盖给出的键，scale/layout 等设置保持不动。改完要 `updateSettings()` + `render()`。夜间看谱的暗场换色就是这么做的（ScoreViewer 的 NIGHT/DAY_RESOURCES）
- **拍点光标/选区/音符高亮都是外部 CSS 类**（`.at-cursor-bar` / `.at-cursor-beat` / `.at-selection` / `.at-highlight`），alphaTab 只 `classList.add`，一条样式都不注入——`enableCursor`/`enableAnimatedBeatCursor`/`enableElementHighlighting` 默认全开，所以"没写 CSS"= 播放时什么指示都没有。现已在 `index.css` 里给了光标样式（小节洗色 + 拍点竖线），`.at-highlight` 故意留空（音符染色会盖掉次要声部灰、且体系内没有合适的高对比色）
- **光标用 `transform: scale(w,h)` 定位**（`setBounds` → `translate() scale()`），所以 `.at-cursor-*` **不能加 border / border-radius / box-shadow**——会被横向缩放成巨框；只能用 `background`。`.at-cursor-bar` 的 bounds 是整个 master bar，`.at-cursor-beat` 是 3px 宽竖线
- 平滑追帧在 `prefers-reduced-motion` 下要手动关（`enableAnimatedBeatCursor = false`），alphaTab 自己没有这个开关
- **播放跟随滚动必须显式指 `settings.player.scrollElement`**：默认是 `"html,body"`，而本页 body 根本不滚（滚动的是 `.at-viewer`），所以播放到屏幕末尾永远不会翻页——症状就是"谱面不动、光标跑出视野"。要指到 api 容器的**父级**：ScoreViewer 现在是「外层 `.at-viewer` 滚动 + 内层容器交给 alphaTab 渲染」。指容器自身会让 `getOffset` 把当前 `scrollTop` 累加进滚动目标，逐次漂移
- 滚动只在**真正播放**时发生（`isPlayingUpdate` 才把 `shouldScroll` 置真）；暂停时 seek 不会滚动，所以拿"暂停 + 设 tickPosition"去验证翻页会得到假阴性
- 默认 `ScrollMode.Continuous` 的语义是"每换一条系统，把该系统顶对齐到滚动容器顶"（`VerticalContinuousScrollHandler`），横向布局走 `HorizontalContinuousScrollHandler`；`scrollOffsetY` 为正会把系统顶推到视口上方（裁掉），要留白得用负值
- 跟随方式可热切：改 `settings.player.scrollMode` 后调 `updateSettings()` 即可——它会经 `_setupOrDestroyPlayer → _updateCursors → _updateScrollHandler` 重建处理器，不用 `render()`，播放中切换也不中断。`ScrollMode.OffScreen` 是"当前小节跑出视野才滚"，视口比一条系统高时（正常缩放）两种模式差别明显；放大到系统比视口还高时两者几乎一样
- **headless Chrome + `--virtual-time-budget` 验证不了滚动**：虚拟时间会冻结音频时钟与原生平滑滚动，`scrollTo({behavior:"smooth"})` 永远停在 0。要验证就用 CDP（`--remote-debugging-port` + `Page.captureScreenshot`）在真实时间里跑
- **alphaTab 把多个 `<part>` 当独立音轨，按顺序排成各自的系统**。Audiveris 常把一页钢琴谱拆成两个 part（如 `Voice` + `LH`，甚至凭空多出一行空谱表），于是页面顶部十几行全是空谱表、真正的音乐被排到很下面，而播放是两条音轨一起发声——症状就是"页面上看不到内容但播放正常"。`src/lib/musicxml.ts` 在 `api.load` 前把多 part 合并成单 part：`<staff>` 编号顺延、后续 part 的谱号补进首小节 `<attributes>`、每小节用 `<backup>`（时值 = 该 part 首段时值总和）叠时间轴；纯休止的 part 直接丢弃。合并失败一律回落到原始字节
- 合并的一个已知代价：真正多乐器的谱会变成单音轨，失去 PlayerBar 的"按乐器静音"（该 app 的场景里多 part 几乎都是 OMR 产物，可接受）
- **合并绝不能丢 `<direction>` / `<sound tempo>`**：速度标记常只写在某一个 part 里（Moonlight 实测：♩=52 只存在于 P2，P1 一条 direction 都没有），当成"重复标记"跳过会让 alphaTab 回落到默认 120 BPM——听感"快了一倍多"，但 `endTick` 完全不变（tick 与 tempo 无关），**验证速度必须看 `api.endTime`（ms）**，不能看 endTick
- 合并时另外两件会静默错音的事：各 part 的 `<divisions>` 不一致要按比例换算时值；中途的 `<attributes><clef>` 要搬到合并后的对应谱表（只搬 clef，别搬 divisions/key/time）
- **音色要取"承载音乐"那条 part 的 `<midi-instrument>`**：Audiveris 常把第一个 part 标成 Voice Oohs（`midi-program` 54），沿用第一条会让整首曲子用人声合唱发声（实测用户反馈"音色有点奇怪"）。判断哪条是主体必须在**合并前**数音符——合并会把后续 part 的音符搬进首 part（本例 P1 从 32 个实音符变成 915），合并后再数就永远选中第一条
- 改合并逻辑时先量数据再改代码：`score.xml` 的 part/谱表/每小节音符数用 ElementTree 数一遍，再和 alphaTab 载入后的 `score.tracks[i].staves[j].bars[k]` 音符数对齐——两边对不上就是转换写错了（踩过：改写 `<staves>` 之后再读 `staffCount(首 part)`，偏移量被重复累加，音符全跑到第 4、5 行谱表）

## 音符纠错编辑（score-edit.ts，v0.6）

- **模型↔XML 映射没有捷径**：alphaTab 的 MusicXML importer 不在模型上留任何溯源（`Note.id` 是自己的全局 id），也没有 MusicXML 导出器——改完写回 `score.xml` 只能自建映射。实测最稳的做法不是逐行复刻 importer（游标/displayEnd 过渡链 + consolidate 补位太脆弱，55 小节曲子能挂 11 个小节），而是**匹配和映射把两侧的"占位 beat"全部过滤掉**：模型侧 `isEmpty === true`（importer 的 gap 占位、consolidate 给全空 voice 补的都算），走查侧只产出真实 beat（非 `<chord/>` 的 `<note>` 开新 beat、`<chord/>` 并入最后的真实 beat、grace 也是 beat），然后按内容对候选 voice 做全等比对（beat 数/grace/每拍音符数；**rest 的模型 notes 是 0，但 noteEls 存着 XML `<note>` 元素恒为 1**，别拿它比）。对不上就禁编辑该小节，宁少勿错
- **alphaTab 模型的音高/时值约定（实测核对过）**：`Note.tone` 0=C…11=B；`Note.octave` = MusicXML octave **+ 1**（`realValue = octave*12 + tone`，MIDI C4=60）；`Duration` 枚举值是"分母"式（1=全音符、4=四分音符），ticks = 1920/值，四分音符 480 tick；非 tuplet 的 beat `tupletDenominator = -1`（不是 1，判三连音要用 `> 1`）
- **importer 给每个普通 beat 都设 `overrideDisplayDuration`**，`_calculateDuration()` 里它优先于 duration/dots——改时值只改 `beat.duration/dots` 谱面宽度不变，必须同步改 `overrideDisplayDuration`（ticks）
- **同一 AlphaTabApi 实例连续多次 `load()` 会坏**：第 3 次加载同一份字节，个别小节的和弦音符会被解析丢（模型出现无音符的 beat）——坑在 api 的跨 load 状态，与内容无关（对照：全新实例解析 100% 正常）。生产里保存后用 `key={...loadKey}` 整体重挂 ScoreViewer（destroy + 新实例）就是对的；写探针/测试时**每次 load 都要开新 api**
- dry-run 验证法（保留这个方法论）：临时探针页 + CORS 静态服务把 `~/Library/Application Support/.../scores/<id>/score.xml` 喂给浏览器，走生产同款链路（parseScoreDocument + normalizeScoreData ?? 原字节）加载后 buildEditContext 全谱比对，再真实执行改音高/改时值/转休止/删除 → 序列化 → 全新 api 重载复验 → 全部撤销 → 再复验。5 份真实 OMR 产物 211/211 小节通过后才放开 UI
- 已知限制（有意为之）：tie/slur 跨音符联动不处理（改 tie 音符两端会失配）；`render()` 不重新生成 MIDI，编辑后的播放要等保存重载；GP 谱无导出器不可编辑，`.atx` 继续走 alphaTex 校对编辑器

## 跟随练习模式（score-follow.ts + midi.rs，v0.7）

- **纯内容匹配（音高集合）有理论上限**：弹到哪跟到哪的判定只看音高多重集，重复的音乐内容与"重弹刚练的段落"在音高层面**不可区分**。探针实测任何内容型重弹守卫都会在重复音型曲谱上误吞正常 feed（River Flows in You 完美演奏被吞 30 次），最终方案是**不设重弹守卫**——重复弹奏靠"光标只进不退 + 漂移后点谱面重锚定"兜底；完整解法是在线 DTW（带时间连续性），留给后续迭代
- **前进必须限幅 d ∈ {0,1}**（d0 直击 + d1 恢复）：宽窗（≥3 步）在琶音类曲谱上必然被"错音碰巧像后面某步"诱跳一次，之后单调前进永久漂移（整首失配、数百 stray）。恢复通路靠**远距精确恢复**（d ∈ [2,12) 且 score ≥ 0.95 且 precision = 1.0，即弹的确实是某步的精确内容）——错音簇几乎不可能伪造精确命中
- **precision（弹的音 ∩ 该步 / 弹的音）是错音与漏弹的真正判别器**：漏弹恢复时弹的是某一步的精确内容（p=1.0），错音簇必然混入谱外音（p < 0.9）。加权和用 0.7·p + 0.3·r（precision 主导）：手分离子集演奏 p=1、r 低 → 分数仍高
- 判定顺序重要：d0 推进 → d1 → 原地等待 → 远距恢复 → stray。原地等待放 d1 之后（音阶进行里下一簇与当前步 p≈0.5，先判 stay 会吞掉漏弹恢复）
- MIDI 管线：`midir` 蓝牙键盘经系统 CoreMIDI 配对后就是普通端口（无需应用侧权限）；连接被系统关闭时 midir 回调收到 `[0xF0, 0xFF]`，据此发断开事件；`MidiInputConnection` 是泛型（`<T>` 对应回调共享数据，用 `()`）
- 前端事件闭包跨渲染存活：midi://note 的 listener 在 toggleFollow 时订阅（unlisten 存 ref），闭包里只能用 ref 和 setState，不能直接读 state（陈旧闭包）
- alphaTab 自绘光标：`boundsLookup.findBeat(beat)` 给容器绝对坐标（`onNotesX` 是光标 x，`masterBarBounds.visualBounds.y/h` 是系统高），overlay div 放进 alphaTab 容器内即可；bounds 在 `postRenderFinished` 后才有效（重绘后要重算）；这是自绘 div（left/top 定位），不走 alphaTab 光标的 transform:scale 机制，可以安全用圆角/border

## Audiveris（OMR）

- CLI 实测（5.11.0）：`Audiveris -batch -export -output <dir> <input.png|pdf>`，位置参数即可；每张图一个 book，**PDF 自带多 sheet**
- **jpackage dmg 自带 JRE**（Contents/runtime），无需系统 Java；dmg 挂载要 `yes | hdiutil attach`（AGPL 许可交互会卡住非交互调用）
- OCR 语言包在 `~/Library/Application Support/AudiverisLtd/audiveris/tessdata/`，**必须用 tessdata 主仓库的 legacy 版**——tessdata_best/fast（纯 LSTM）会报 "legacy engine requested" 且 OCR 静默失效（音符不受影响）
- **低分辨率图（谱线间距 < 12px）会被 "Sheet ignored" 拒绝导出 → 进程 exit 1**。导入/识别前用 sips 放大（`--resampleWidth`），见 `omr.rs::prepare_input`，目标宽度可在设置页调
- **重跑会覆盖同名 .mxl**——判断"本次是否有产出"必须用文件 mtime ≥ 运行开始时间，不能用前后文件集合 diff（我们在这栽过：重新识别误报"未能导出"）
- 六线谱（TAB）Audiveris 识别不了（官方限制）：谱线会检出但被忽略，产出几乎无音符的空谱。我们的对策：`tabdetect.rs` 行中位数法检测 6 线谱 → 直接走 VLM 转录
- Audiveris 的 `-playlist` 是把每张图当**独立乐章**（导出多个 .mxl、小节各自编号）——想"多张图连成一首"要用图片纵向拼接（`import.rs::concat_images`），别用 playlist
- **多乐章产出不能取 `produced.first()`**：目录遍历顺序不可靠。多页 PDF 也会被拆成多个 `.mxl`（`original.mvt1.mxl` / `mvt2…`）——实测 4 页 Für Elise 拆成 mvt1（76 小节，真曲）+ mvt2（5 小节残片，连拍号都没识别出来），拿到残片就是"识别没内容、播放只有几小节"。现按"小节数 → 音符数"挑内容最多的（`mxl::count_measures`），日志里写明产出几个、选了哪个
- **速度可能只以 `<words>72</words>` 形式存在**：Audiveris 认出了数字却没生成 `<metronome>`/`<sound tempo>`，alphaTab 就用默认 120 BPM（实测谱面 ♩=72 → 播放快 1.67 倍，`endTime` 57000ms vs 95000ms）。`musicxml.ts::ensureTempo` 在加载时把开头两小节里的纯数字速度文字补成 `<sound tempo>`，并删掉原文字（否则谱面上会多画一个孤零零的 "72"）。数字来自谱面本身，不是猜的；这条在前端做，存量谱子不用重新识别
- **超大画布 PDF 会被 `Too large image` 整本拒收**：Audiveris 固定按 300DPI 渲染 PDF（`ImageLoading.pdfResolution` 常量），页面 MediaBox 大（实测 2279×3401pt ≈ 80×120cm 扫描件）时渲染出 1.35 亿像素，超过 `LoadStep.maxPixelCount`（默认 2000 万）→ 每页 `flagged as invalid` → `Sheet removed` → 正常退出但零产出（错误是 "Audiveris 未能导出"，日志尾部才有真相）。对策：`omr.rs::pdf_render_dpi` 按 `pdf::page_sizes`（扫 MediaBox，平台兜底）反算放得下的最高 DPI，经 `-constant org.audiveris.omr.image.ImageLoading.pdfResolution=<dpi>` 下发（用户在设置里手填过 `pdfResolution` 则不覆盖）；图片输入同理走 `prepare_input` 等比缩到 `PIXEL_BUDGET`。降 DPI 不会踩"分辨率太低"：该 PDF 114DPI 时间距≈31px，远高于 12px 下限
- **识别进度不能按「日志里出现 Sheet」一刀切 50%**：引擎每页要跑约 20 个 `StepMonitoring ... | STEP`，5 页 PDF 实测 5-7 分钟，一刀切会让进度条从第一行页日志起就停在 50%（用户以为卡死，实测任务其实在正常跑）。现在 `run_batch` 接收总页数（`pdf::page_count`，图片=1），按行首 `[book#N]` + 步骤名换算 5%→90%，导出 95%；页数未知按每页 15% 渐进。另外 stdout 日志要逐行 flush（BufWriter 会攒到任务结束才落盘），**stderr 必须与 stdout 同时排空**——否则引擎往 stderr 写满管道缓冲时会阻塞在写操作上，那才是真卡死

## 图像处理（macOS 内置工具，零外部依赖）

- `sips`：AVIF/WebP→PNG（`-s format png in --out out`，注意 **空格分隔不是 =**）、PDF 首页渲染封面、图片放大
- `mdls -name kMDItemNumberOfPages -raw x.pdf`：PDF 页数
- 谱线检测（tabdetect.rs）核心教训：**浅灰谱线（亮度~229）用暗像素计数/Otsu 都会漏**；改用「行中位数亮度显著低于背景」（谱线横贯整行 → 行中位数=线色；文字行中位数仍是白）——对深浅谱线通吃

## VLM 六线谱识别（vlm.rs）

- **推理型模型（如 deepseek-flash）默认会把输出预算全烧在思考上**：content 为空、finish_reason=length。解法按优先级：默认开推理 + max_tokens 32768（实测推理让转录完整度 +55%）；请求带 `thinking: {"type":"disabled"}` 作为降级档；严格端点 400 时自动去掉字段重试
- **长生成（~4 分钟）响应流会被网关掐断**（reqwest "error decoding response body"）——必须自动重试 3 次
- 实测对比数据（同一张 TAB）：推理关 4s/81 音符记号/半首 vs 推理开 234s/126 音符记号/整曲
- 协议是 OpenAI 兼容 chat/completions；各平台只差 Base URL；`GET /models` 拉模型列表部分平台不支持（DashScope 就没有），前端要留手动输入
- **测试 VLM 必须用程序同款输入**——曾因探针用原图、程序用放大图导致线上才暴露问题

## Tauri 平台坑

- **用系统程序打开文件走 Rust 侧 `tauri_plugin_opener::open_path`**，别用前端 `openPath()`：JS 侧要配 `opener:allow-open-path` 的路径 scope，Rust 侧不受这个限制，还能把失败原因（文件不存在 / 不在数据目录 / 系统打开失败）原样带回前端。`open_score_asset` 复用 `ensure_inside_data_dir` 防目录穿越

- **同步 command 跑在主线程**：`blocking_pick_files()` 之类会与 macOS 面板事件循环死锁（光标转菊花）→ 弹对话框/耗时操作的 command 必须 `async fn` + `spawn_blocking`
- `libc::kill` 只有 unix；Windows 终止进程用 `taskkill /PID <pid> /F` + `std::os::windows::process::CommandExt::creation_flags(0x08000000)`（要显式 use trait），存活探测用 `tasklist /FI`
- **Cargo.toml 里 `[target.'cfg(windows)'.dependencies]` 不能插在 [dependencies] 中间**——TOML 表会把后面的键吞进平台段（我们断送过 reqwest/base64 的 mac 编译）
- `tauri.conf.json` resources 的 glob 要 `resources/engine/**/*`（`**` 不匹配）；**资源落点层级有歧义**（编译期能过、运行时路径对不上）——运行时用多候选探测（`engine/`、`resources/engine/`、根），见 omr.rs resolve_engine
- macOS 打 dmg：tauri 的 bundle_dmg.sh 依赖 Finder AppleScript，自动化环境常超时（-1712）→ 手工 `hdiutil create -volname X -srcfolder <app> -format UDZO` 兜底
- 前端拖拽监听（`getCurrentWebview().onDragDropEvent`）在纯浏览器预览会抛异常——必须 try/catch 包住，否则 React 整树崩掉（白屏）
- **重复构建时报 `Permission denied (os error 13)`，日志停在 `TAURI_ENV_TARGET_TRIPLE` 后**：Tauri 复制 Audiveris/JRE 资源时保留 `0444` 权限，下次 `fs::copy` 无法覆盖生成副本。`build_support.rs` 在复制前仅为 Cargo 输出目录 `resources/engine` 内的普通文件补 owner-write，保留执行位、不跟随符号链接、不修改源码资源；不要只手动 chmod 一次（下次复制又会变只读）。回归测试：在 `src-tauri` 下运行 `cargo test --test build_resources`

## CI 打包（2026-11 实测）

- `src-tauri/resources/engine/`（185MB，gitignore）CI 里没人拷贝——工作流在构建前从 **Audiveris 官方 Release** 拉取：macOS 挂载 dmg 拷 `.app`，Windows `msiexec /a` 管理提取得 `bin/Audiveris.exe`+JRE；tessdata 用 tessdata 主仓库 legacy 包。按 `engine-<版本>-<平台>` 进 actions/cache，只有首跑下载。**Audiveris 的 Release tag 无 `v` 前缀**（`releases/download/5.11.0/...`），拼 `v5.11.0` 会 404
- **`macos-14` runner 已退役**，报错是 `The configuration 'macos-14-arm64-us-default' is not supported`（内部区域标签）——用 `macos-15`
- **curl 大文件从 GitHub Releases 下载会被中途 reset（exit 56），且不在 `--retry` 的瞬态错误清单里**（只覆盖超时/HTTP 408/429/5xx）——要 `--retry-all-errors` + `-C -` 断点续传 + 外层重试循环
- `msiexec /a` 的 `TARGETDIR` 要 **Windows 反斜杠 + 尾反斜杠**；但尾反斜杠紧跟引号会转义引号（`\"`）——路径无空格时干脆不加引号
- 诊断 CI 失败不依赖 gh 登录：build 步骤 `tee` 日志、失败时 `tail` 进 `$GITHUB_STEP_SUMMARY`（公开可读）

## 发布流程

- 版本号存在三处：package.json / src-tauri/Cargo.toml / src-tauri/tauri.conf.json（+ Cargo.lock）——**不要手改**，跑 `bash scripts/release.sh x.y.z`（校验工作区干净/远端不分叉/tag 不重复，push 失败自动走 7890 代理）
- tag 推送后 CI（.github/workflows/build.yml）自动构建双平台并创建 GitHub Release；release job 单独 `contents: write` 最小权限
- 项目 skill：`.zcode/skills/release/SKILL.md`（agent 触发 `/release x.y.z`）
- 实测：直连 GitHub 间歇失败，git push 走 `git -c http.proxy=http://127.0.0.1:7890 ...` 稳定

## Skill 位置

- ZCode 项目级 skill 读 `<repo>/.zcode/skills/` 与 `<repo>/.agents/skills/`（后者是跨工具标准，Claude/Copilot/Hermes 等也读），用户级在 `~/.agents/skills/`
- impeccable（前端设计规范 skill，v4.8）装在 `.agents/skills/impeccable/`（跨工具共享，单一来源），**不入库**（19MB 含引擎，npx 安装物）——新环境重跑 `npx impeccable install` 即可；`.github/` 下 Copilot 专属副本已移除——如需 Copilot 支持重跑 `npx impeccable install` 选 GitHub 目标
- 同名 skill 按发现顺序第一个生效：user .zcode → user .agents → workspace .zcode → workspace .agents → 插件

## 工作方式（用户明确要求过的）

- **修问题修根因**，不给出绕过性的答案（例：推理模型空输出，正确解是开推理+加预算+阶梯降级，不是一刀切关推理）
- **验证必须用程序实际运行的条件**，探针通过≠链路通过（例：探针用原图、程序用放大图，线上才暴露流中断）
- 报错信息要带具体原因（HTTP 状态码/finish_reason/引擎日志尾部），不允许只有退出码
- 网络差时的可用性排序：npm registry 稳定 > unpkg 稳定 > jsdelivr/raw.githubusercontent 间歇失败（重试循环 5-10 次通常能过）；本机代理可用（127.0.0.1:7890）
- python 脚本改文件后 shell cwd 可能变——命令一律用绝对路径或显式 cd
