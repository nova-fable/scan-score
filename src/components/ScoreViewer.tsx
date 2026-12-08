// alphaTab 封装：加载乐谱字节，渲染谱面 + 内置合成器播放
import { useEffect, useRef, useState } from "react";
import { AlphaTabApi, ScrollMode, Settings, model, synth } from "@coderline/alphatab";
import { normalizeScoreData } from "../lib/musicxml";

/// 播放跟随方式：
/// - line：每换一条系统就把该系统顶对齐到容器顶（ScrollMode.Continuous，MuseScore 那种）
/// - onDemand：当前小节跑出视野才滚动（ScrollMode.OffScreen，画面更安静，适合反复练同一段）
export type FollowMode = "line" | "onDemand";

export interface ViewerCallbacks {
  onScoreLoaded?: (score: model.Score, trackInfos: { track: model.Track; name: string }[]) => void;
  onPlayerState?: (playing: boolean) => void;
  onPosition?: (currentTimeMs: number, endTimeMs: number, currentTick: number) => void;
  onFinished?: () => void;
  /// 修正模式:点击音符头(需要 core.includeNoteBounds)
  onNoteMouseDown?: (note: model.Note) => void;
  /// 修正模式:点击休止/空拍(音符点击会先触发 beat 再触发 note,休止只有 beat)
  onBeatMouseDown?: (beat: model.Beat) => void;
}

interface Props {
  data: Uint8Array | null;
  /// 暗场看谱：谱面用奶油墨、谱线降一档（层级：音符 > 小节线 > 谱线）
  night?: boolean;
  /// 循环练习中：当前小节洗色与拍点竖线加重（与校准轨金标呼应）
  loopActive?: boolean;
  /// 播放跟随方式（见 FollowMode）
  follow?: FollowMode;
  /// 跟随练习模式：MIDI 对齐到的当前拍（null = 尚未开始/已停止）
  followBeat?: model.Beat | null;
  /// 跟随模式下点击谱面重新对齐
  followReanchor?: (beat: model.Beat) => void;
  /// 小节批注徽标：小节左上角贴小金标（kind: hard 难点/note 备注/target 目标）
  markedBars?: { barIndex: number; kind: "hard" | "note" | "target"; text: string }[];
  onReady?: (api: AlphaTabApi) => void;
  callbacks?: ViewerCallbacks;
}

/// 声音字体（GeneralUser GS，打包进 public/soundfont/）
export const SOUNDFONT_URL = "/soundfont/GeneralUser.sf2";

// alphaTab 的 Color 类没有从 ESM 包导出，换色只能走 Settings.fillFromJson
// （部分 JSON 只覆盖给出的字段，其余设置保持不变）
const NIGHT_RESOURCES = {
  mainGlyphColor: "#e8e0cb",
  secondaryGlyphColor: "rgba(232, 224, 203, 0.45)",
  staffLineColor: "rgba(232, 224, 203, 0.38)",
  barSeparatorColor: "#b9b09a",
  scoreInfoColor: "#e8e0cb",
  barNumberColor: "#d5b85c",
};

// alphaTab 1.9 出厂默认值（日间恢复用）
const DAY_RESOURCES = {
  mainGlyphColor: "#000000",
  secondaryGlyphColor: "rgba(0, 0, 0, 0.4)",
  staffLineColor: "rgb(165, 165, 165)",
  barSeparatorColor: "rgb(34, 34, 17)",
  scoreInfoColor: "#000000",
  barNumberColor: "rgb(200, 0, 0)",
};

// 字体目录必须显式写进 settings：alphaTab 的 Environment.fontDirectory 在模块求值时就固定了，
// 而这里的 import 早于任何赋值，所以打包后它会落到 <assets>/font/（不存在）→ 字体加载失败 →
// 谱面静默不渲染（只有声音，因为播放不需要字体）。index.html 里的 ALPHATAB_FONT 是同一件事的兜底。
const FONT_DIRECTORY = "/font/";

const scrollModeOf = (follow: FollowMode) =>
  follow === "onDemand" ? ScrollMode.OffScreen : ScrollMode.Continuous;

export default function ScoreViewer({
  data,
  night = false,
  loopActive = false,
  follow = "line",
  followBeat = null,
  followReanchor,
  markedBars = [],
  onReady,
  callbacks,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<AlphaTabApi | null>(null);
  const cbRef = useRef(callbacks);
  cbRef.current = callbacks;
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  const reanchorRef = useRef(followReanchor);
  reanchorRef.current = followReanchor;
  /// 跟随光标的容器坐标（boundsLookup 是容器绝对坐标，滚动不变）
  const [followBox, setFollowBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  /// 批注徽标的容器坐标
  const [markBadges, setMarkBadges] = useState<
    { left: number; top: number; kind: "hard" | "note" | "target"; text: string }[]
  >([]);
  /// 六线谱：活动音符的品/弦位置高亮框（noteHeadBounds，容器坐标）
  const [noteHits, setNoteHits] = useState<
    { left: number; top: number; width: number; height: number }[]
  >([]);
  /// 当前谱是否含弦乐器谱表（决定要不要开 TAB 行与音符高亮）
  const stringedRef = useRef(false);

  // 初始化 api（一次）
  useEffect(() => {
    const el = containerRef.current;
    const scroller = scrollRef.current;
    if (!el || !scroller) return;

    const settings = new Settings();
    settings.core.engine = "svg";
    // worker 由 @coderline/alphatab-vite 插件配置，保持默认开启
    settings.player.enablePlayer = true;
    settings.core.fontDirectory = FONT_DIRECTORY;
    settings.player.soundFont = SOUNDFONT_URL;
    // 音符级命中数据:音符纠错编辑靠它把点击定位到具体 Note(noteMouseDown 事件的前提)。
    // 全量构建 note bounds 有少量渲染开销,换编辑能力值得。
    settings.core.includeNoteBounds = true;
    // 拍点光标默认是平滑追帧；减动效偏好下改成逐拍跳（alphaTab 没有这个开关，得自己接）
    settings.player.enableAnimatedBeatCursor = !window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    // 播放跟随滚动：alphaTab 默认滚 "html,body"，而本页 body 不滚动（滚动的是 .at-viewer），
    // 不指到真正的滚动容器上，播放到屏幕末尾就永远不会翻页。
    // 必须指到 api 容器的**父级**——指容器自身会让 getOffset 把当前 scrollTop 累加进去，逐次漂移。
    settings.player.scrollElement = scroller;
    settings.player.scrollMode = scrollModeOf(follow);

    const api = new AlphaTabApi(el, settings);
    apiRef.current = api;

    // Shift + 滚轮 = 横向滚动(分页布局下翻列、横向布局下加速翻页;浏览器默认 shift+wheel 是横向,但容器未必接)
    const onWheel = (e: WheelEvent) => {
      if (!e.shiftKey) return;
      e.preventDefault();
      scroller.scrollLeft += e.deltaY;
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });

    api.scoreLoaded.on((score) => {
      // 六线谱曲目（AI 转录的 alphaTex / GP）：弦乐器谱表开启原生 TAB 行渲染。
      // alphaTex 的 fret.string 记法已经带品弦数据，缺的只是 showTablature 开关；
      // 五线谱表保留（标准记谱 + TAB 双行，与 Guitar Pro 一致）
      let stringed = false;
      let flipped = false;
      for (const t of score.tracks) {
        for (const st of t.staves) {
          if (st.isStringed) {
            stringed = true;
            if (!st.showTablature) {
              st.showTablature = true;
              flipped = true;
            }
          }
        }
      }
      stringedRef.current = stringed;
      if (flipped) api.render();
      cbRef.current?.onScoreLoaded?.(
        score,
        score.tracks.map((t) => ({ track: t, name: t.name })),
      );
    });
    // 播放中在 TAB 行的对应品/弦上高亮：activeBeatsChanged 需 includeNoteBounds（已开）。
    // noteHeadBounds 指向标准谱音头，不是 TAB 行——品数字在 SVG 里是 <text>，
    // 取「beat x 范围内、位于该 beat 音头下方」的数字/x 文本当作品数字
    api.activeBeatsChanged.on((args) => {
      const container = containerRef.current;
      if (!stringedRef.current || !api.boundsLookup || !container) {
        setNoteHits([]);
        return;
      }
      const cRect = container.getBoundingClientRect();
      const texts = Array.from(container.querySelectorAll<SVGTextElement>("svg text"))
        .map((t) => {
          const r = t.getBoundingClientRect();
          // boundsLookup 是容器绝对坐标，getBoundingClientRect 是视口坐标——统一转容器坐标
          return {
            cx: r.left + r.width / 2 - cRect.left,
            cy: r.top + r.height / 2 - cRect.top,
            left: r.left - cRect.left,
            top: r.top - cRect.top,
            w: r.width,
            h: r.height,
            s: t.textContent ?? "",
          };
        })
        .filter((g) => /^[\dx]+$/.test(g.s));
      const hits: { left: number; top: number; width: number; height: number }[] = [];
      for (const beat of args.activeBeats) {
        const bb = api.boundsLookup.findBeat(beat);
        if (!bb?.notes?.length) continue;
        const x0 = bb.realBounds.x;
        const x1 = x0 + bb.realBounds.w;
        // 标准谱音头下缘 ≈ TAB 行上缘（Guitar Pro 布局标准谱在上、TAB 在下）
        const stdBottom = Math.max(
          ...bb.notes.filter((nb) => nb.note.isStringed).map((nb) => nb.noteHeadBounds.y + nb.noteHeadBounds.h),
          -Infinity,
        );
        const glyphs = texts.filter(
          (g) => g.cx >= x0 && g.cx <= x1 && (stdBottom === -Infinity || g.cy > stdBottom + 2),
        );
        if (glyphs.length > 0) {
          for (const g of glyphs) {
            hits.push({ left: g.left - 2, top: g.top - 1, width: g.w + 4, height: g.h + 2 });
          }
        } else {
          // TAB-only 谱面：noteHeadBounds 本就指品数字，直接用它兜底
          for (const nb of bb.notes) {
            if (!nb.note.isStringed) continue;
            const b = nb.noteHeadBounds;
            hits.push({ left: b.x - 3, top: b.y - 1, width: b.w + 6, height: b.h + 2 });
          }
        }
      }
      setNoteHits(hits);
    });
    api.playerStateChanged.on((args) => {
      cbRef.current?.onPlayerState?.(args.state === synth.PlayerState.Playing);
    });
    api.playerPositionChanged.on((args) => {
      cbRef.current?.onPosition?.(args.currentTime, args.endTime, args.currentTick);
    });
    api.playerFinished.on(() => {
      // alphaTab 在 A-B 循环「回绕」时也会触发 finished —— 那时音乐其实还在继续。
      // 若把它当成「播完了」：播放按钮退回▶，且依赖 playing 的逻辑（自动速度爬梯等）全失效。
      // 判据：播放器仍处于 Playing 就不算结束。
      if (api.playerState === synth.PlayerState.Playing) return;
      cbRef.current?.onFinished?.();
    });
    api.noteMouseDown.on((note) => {
      cbRef.current?.onNoteMouseDown?.(note);
    });
    api.beatMouseDown.on((beat) => {
      cbRef.current?.onBeatMouseDown?.(beat);
    });

    readyRef.current?.(api);

    return () => {
      scroller.removeEventListener("wheel", onWheel);
      try {
        api.destroy();
      } catch {
        // ignore
      }
      apiRef.current = null;
    };
  }, []);

  // 暗场换色：alphaTab 的谱面颜色只能改渲染资源后重绘，没有 CSS 入口
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    api.settings.fillFromJson({
      display: { resources: night ? NIGHT_RESOURCES : DAY_RESOURCES },
    });
    api.updateSettings();
    if (api.score) api.render();
  }, [night]);

  // 切换跟随方式：updateSettings() 会经 _setupOrDestroyPlayer → _updateCursors 重建滚动处理器，
  // 不需要重绘，播放中切换也不中断
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    api.settings.player.scrollMode = scrollModeOf(follow);
    api.updateSettings();
  }, [follow]);

  // 跟随光标定位：followBeat 变化或谱面重绘（夜色切换/缩放都会触发 render）后重算。
  // boundsLookup 在 postRenderFinished 时才有效（worker 回传并 finish 之后）
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const update = () => {
      if (!followBeat || !api.boundsLookup) {
        setFollowBox(null);
        return;
      }
      const b = api.boundsLookup.findBeat(followBeat);
      if (!b) {
        setFollowBox(null);
        return;
      }
      const mb = b.barBounds.masterBarBounds.visualBounds;
      setFollowBox({
        left: b.realBounds.x,
        top: mb.y,
        width: Math.max(b.realBounds.w, 10),
        height: mb.h,
      });
      // 自动滚动：目标小节不在视口内时滚到上三分之一处
      const scroller = scrollRef.current;
      if (scroller) {
        const bottom = mb.y + mb.h;
        if (mb.y < scroller.scrollTop + 8 || bottom > scroller.scrollTop + scroller.clientHeight - 8) {
          scroller.scrollTo({
            top: Math.max(0, mb.y - scroller.clientHeight / 3),
            behavior: "smooth",
          });
        }
      }
    };
    update();
    const unlisten = api.postRenderFinished.on(update);
    return unlisten;
  }, [followBeat]);

  // 批注徽标定位：findMasterBarByIndex 拿渲染后小节框；重绘/标记变化后重算
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const update = () => {
      if (markedBars.length === 0 || !api.boundsLookup) {
        setMarkBadges([]);
        return;
      }
      const out: { left: number; top: number; kind: "hard" | "note" | "target"; text: string }[] = [];
      for (const m of markedBars) {
        const b = api.boundsLookup.findMasterBarByIndex(m.barIndex);
        if (!b) continue;
        const vb = b.visualBounds;
        out.push({ left: vb.x + 2, top: vb.y - 14, kind: m.kind, text: m.text });
      }
      setMarkBadges(out);
    };
    update();
    const unlisten = api.postRenderFinished.on(update);
    return unlisten;
  }, [markedBars]);

  // 跟随模式点击重锚定：点谱面任意音符 → 从那里继续对齐
  useEffect(() => {
    if (!followReanchor) return;
    const el = containerRef.current;
    if (!el) return;
    const onMouseDown = (e: MouseEvent) => {
      const api = apiRef.current;
      if (!api?.boundsLookup) return;
      const rect = el.getBoundingClientRect();
      const beat = api.boundsLookup.getBeatAtPos(e.clientX - rect.left, e.clientY - rect.top);
      if (beat) reanchorRef.current?.(beat);
    };
    el.addEventListener("mousedown", onMouseDown);
    return () => el.removeEventListener("mousedown", onMouseDown);
  }, [followReanchor]);

  // 加载数据变化（自动分流：alphaTex 文本 vs 二进制谱格式）
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !data) return;
    const head = new TextDecoder().decode(data.subarray(0, 16)).trimStart();
    if (head.startsWith("\\")) {
      // AI 六线谱识别产出的 alphaTex
      api.tex(new TextDecoder().decode(data));
    } else {
      // OMR 常把一页钢琴谱拆成多个 part，alphaTab 会把它们排成各自独立的系统
      // （顶部全是空谱表）——先合并成单 part 多谱表，合并失败就用原始数据
      api.load(normalizeScoreData(data) ?? data);
    }
  }, [data]);

  return (
    <div
      ref={scrollRef}
      className={`at-viewer flex-1 overflow-auto bg-paper-bright ${loopActive ? "at-loop" : ""}`}
    >
      {/* alphaTab 的容器（光标也挂在这里）；滚动交给外层，播放跟随才找得到正确的滚动容器 */}
      <div ref={containerRef} className="relative">
        {followBox && (
          <div
            className="at-follow-cursor"
            style={{
              left: followBox.left,
              top: followBox.top,
              width: followBox.width,
              height: followBox.height,
            }}
          />
        )}
        {markBadges.map((b, i) => (
          <div
            key={i}
            className={`at-mark-badge at-mark-${b.kind}`}
            style={{ left: b.left, top: Math.max(0, b.top) }}
            title={b.text}
          >
            {b.kind === "hard" ? "▲" : b.kind === "target" ? "◎" : "✎"}
          </div>
        ))}
        {noteHits.map((h, i) => (
          <div key={`n${i}`} className="at-note-hi" style={h} />
        ))}
      </div>
    </div>
  );
}
