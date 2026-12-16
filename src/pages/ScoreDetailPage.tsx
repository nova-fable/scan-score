import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlphaTabApi, LayoutMode, midi, model, synth } from "@coderline/alphatab";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, events, readAssetBytes, type BarMark, type MidiNoteEvent, type PracticeState, type ReviewDiff, type ReviewOutcome, type Score } from "../lib/tauri";
import { analyzeSheetLayout, type SheetSystem } from "../lib/sheet-layout";
import { parseScoreDocument } from "../lib/musicxml";
import {
  buildEditContext,
  durationChoices,
  opDeleteNote,
  opSetDuration,
  opShiftPitch,
  opToggleRest,
  pitchName,
  readPitch,
  refreshScore,
  resolveNote,
  resolveRestBeat,
  validateAndSerialize,
  type EditContext,
  type JournalEntry,
  type NoteTarget,
} from "../lib/score-edit";
import { applyExpectedPitch, applyReviewDiff } from "../lib/review-apply";
import {
  CLUSTER_WINDOW_MS,
  FollowAligner,
  extractFollowSteps,
  type FollowScope,
  type FollowStatus,
} from "../lib/score-follow";
import { WaitGate } from "../lib/wait-gate";
import { encodeWav } from "../lib/wav-encode";
import { wavToMp3 } from "../lib/mp3-encode";
import { useT } from "../lib/i18n";
import { useUi } from "../stores/ui";
import { useDialog, useDismissOnEsc } from "../lib/useDialog";
import { openOriginalWindow } from "../lib/score-window";
import ScoreViewer, { type FollowMode } from "../components/ScoreViewer";
import OriginalSyncPanel from "../components/OriginalSyncPanel";
import PlayerBar from "../components/PlayerBar";
import ConfirmDialog from "../components/ConfirmDialog";
import {
  IconCaretDown,
  IconCaretLeft,
  IconCaretRight,
  IconClose,
  IconEdit,
  IconLayoutHorizontal,
  IconLayoutPage,
  IconMoon,
  IconOverflow,
  IconSun,
} from "../components/icons";

interface TrackInfo {
  track: model.Track;
  name: string;
  muted: boolean;
}

/// 把练习状态里的音频相关项落到播放器（音量/速度/节拍器/预备拍）。
/// 练习状态是异步取回的：scoreLoaded 那一刻拿到的可能只是 React Query 缓存里的旧值，
/// 之后 refetch 回来要再落一次，否则「界面显示 / 实际听到 / 库里存的」三者对不上
/// （表现：滑杆显示一个值，实际是满音量）。
function applyAudioSettings(api: AlphaTabApi, p: PracticeState) {
  const player = api.player;
  if (!player) return;
  try {
    player.playbackSpeed = p.speed;
    player.masterVolume = p.volume;
    // 节拍器/预备拍：alphaTab 用「音量 0 = 关」表达开关
    const metro = p.metronomeVolume ?? 1.5;
    player.metronomeVolume = p.metronomeEnabled ? metro : 0;
    player.countInVolume = p.countInEnabled ? metro : 0;
  } catch {
    // 状态恢复失败不阻断播放
  }
}

const INSTRUMENT_LABEL: Record<string, string> = {
  piano: "钢琴",
  guitar: "吉他",
  other: "其他",
};

/// 复核差异类型 → 中文标签（VLM 的 kind 字段值）
const REVIEW_KIND_LABEL: Record<string, string> = {
  pitch: "音高",
  duration: "时值",
  to_rest: "转休止",
  to_note: "转音符",
  delete: "多余音符",
  other: "其他",
};

/// 夜间看谱是环境偏好（同一间屋子的所有谱共用），不是单曲练习状态。
/// 用 localStorage 同步读取：进页第一帧就是暗的，不会先闪一下整屏白光。
const NIGHT_KEY = "scanscore.viewerNight";

/// 播放跟随方式同样是阅读习惯（不是单曲属性），与夜间模式一起走 localStorage
const FOLLOW_KEY = "scanscore.scrollFollow";

/// 跟随练习的 MIDI 设备偏好（硬件相关，localStorage 即可）
const MIDI_DEVICE_KEY = "scanscore.midiInput";

/// 导出文件名消毒：Windows 禁用字符（/ \ : * ? " < > |）与首尾空白
const safeName = (s: string) =>
  s.replace(/[\\/:*?"<>|]/g, "_").trim().replace(/^\.+/, "_") || "score";

export default function ScoreDetailPage({ scoreId }: { scoreId: string }) {
  const t = useT();
  const openLibrary = useUi((s) => s.openLibrary);
  const openScore = useUi((s) => s.openScore);
  const softDeleteScores = useUi((s) => s.softDeleteScores);
  const showToast = useUi((s) => s.showToast);
  const queryClient = useQueryClient();
  const [atApi, setAtApi] = useState<AlphaTabApi | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState({ currentTimeMs: 0, endTimeMs: 0, currentTick: 0 });
  /// 播放中的当前小节（masterBar.index，0 起）；对照面板同步高亮用
  const [currentBar, setCurrentBar] = useState<number | null>(null);
  const currentBarRef = useRef<number | null>(null);
  const [tracks, setTracks] = useState<TrackInfo[]>([]);
  const [loadKey, setLoadKey] = useState(0); // 重新识别后强制重载
  const scoreModelRef = useRef<model.Score | null>(null);
  const [scale, setScale] = useState<number | null>(null);
  const [layout, setLayout] = useState<"page" | "horizontal">("page");
  // 暗场看谱：整页（谱面 + 头部 + 播放条）压低照度，扫描件默认反色
  const [night, setNight] = useState(() => localStorage.getItem(NIGHT_KEY) === "1");
  // 扫描件反色：跟随夜间，可单独关（带批注/暖纸底的扫描件反转后不一定更好读）
  const [invertScanOverride, setInvertScanOverride] = useState<boolean | null>(null);
  const invertScan = invertScanOverride ?? night;
  const toggleNight = () => {
    const next = !night;
    setNight(next);
    localStorage.setItem(NIGHT_KEY, next ? "1" : "0");
  };
  // 循环练习中：查看器的位置指示加重（父级不持有 PlayerBar 的循环状态，靠上报同步）
  const [loopActive, setLoopActive] = useState(false);
  // 播放跟随方式：逐行跟随（默认）/ 按需翻页
  const [follow, setFollow] = useState<FollowMode>(
    () => (localStorage.getItem(FOLLOW_KEY) === "onDemand" ? "onDemand" : "line"),
  );
  const changeFollow = (next: FollowMode) => {
    setFollow(next);
    localStorage.setItem(FOLLOW_KEY, next);
  };

  // 元数据编辑
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({
    title: "",
    composer: "",
    instrument: "other",
    tags: "",
    referenceUrl: "",
  });

  // 参考链接规范化：没写协议时补 https://，空串归一为 null
  const normalizeReferenceUrl = (raw: string): string | null => {
    const v = raw.trim();
    if (!v) return null;
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`;
  };

  const score = useQuery({
    queryKey: ["score", scoreId],
    queryFn: () => api.getScore(scoreId),
  });

  // 练习状态：跨会话按曲子恢复（速度/音量/循环/布局/缩放/A-B）
  const practice = useQuery({
    queryKey: ["practice", scoreId],
    queryFn: () => api.getPracticeState(scoreId),
  });
  const atApiRef = useRef<AlphaTabApi | null>(null);
  /// 当前移调（PlayerBar 上报，音频导出跟随）
  const transposeRef = useRef(0);
  /// 音频导出渲染进度（null = 未在导出）
  const [audioPct, setAudioPct] = useState<number | null>(null);
  const [audioEncoding, setAudioEncoding] = useState(false);
  const practiceRef = useRef<PracticeState | null>(null);
  /// 已与服务端练习状态对齐过的曲子 id：只对齐一次。
  /// 不能每次渲染都拿查询数据覆盖 practiceRef —— 查询数据是旧的（React Query 不会
  /// 因为本地保存而刷新），下一次 schedulePractice 落库时会拿这份旧数据当基底，
  /// 把刚改的字段（自动爬梯开关、A-B 区间…）悄悄冲回默认值。
  const practiceSyncedFor = useRef<string | null>(null);
  if (practice.data && practiceSyncedFor.current !== scoreId) {
    practiceSyncedFor.current = scoreId;
    practiceRef.current = practice.data;
  }
  // 打印导出用:包住 ScoreViewer 以便收集渲染好的谱面 SVG
  const viewerRef = useRef<HTMLDivElement | null>(null);
  // 跨会话恢复的循环状态也要点亮查看器的位置指示
  useEffect(() => {
    if (practice.data) setLoopActive(practice.data.loopEnabled);
  }, [practice.data]);

  // 练习状态重新取回后（缓存可能是旧值），把音频相关项重新落到播放器上
  useEffect(() => {
    const p = practice.data;
    const a = atApiRef.current;
    if (!p || !a) return;
    applyAudioSettings(a, p);
  }, [practice.data]);

  type PracticePatch = Partial<Omit<PracticeState, "abStart" | "abEnd">> & {
    ab?: { startTick: number; endTick: number } | null;
  };
  const practiceDraftRef = useRef<PracticePatch>({});
  const practiceTimerRef = useRef<number | undefined>(undefined);

  const schedulePractice = (patch: PracticePatch) => {
    if (patch.loopEnabled !== undefined) setLoopActive(patch.loopEnabled);
    Object.assign(practiceDraftRef.current, patch);
    if (practiceTimerRef.current !== undefined) clearTimeout(practiceTimerRef.current);
    practiceTimerRef.current = window.setTimeout(() => {
      const base: PracticeState = practiceRef.current ?? {
        speed: 1,
        volume: 1,
        loopEnabled: false,
        layout: "page",
        scale: 1,
        abStart: null,
        abEnd: null,
        metronomeEnabled: false,
        metronomeVolume: 1.5,
        countInEnabled: false,
        targetBpm: null,
        ladderEnabled: false,
        ladderStep: 2,
      };
      const draft = practiceDraftRef.current;
      const next: PracticeState = {
        speed: draft.speed ?? base.speed,
        volume: draft.volume ?? base.volume,
        loopEnabled: draft.loopEnabled ?? base.loopEnabled,
        layout: draft.layout ?? base.layout,
        scale: draft.scale ?? base.scale,
        abStart: draft.ab === undefined ? base.abStart : (draft.ab?.startTick ?? null),
        abEnd: draft.ab === undefined ? base.abEnd : (draft.ab?.endTick ?? null),
        metronomeEnabled: draft.metronomeEnabled ?? base.metronomeEnabled,
        metronomeVolume: draft.metronomeVolume ?? base.metronomeVolume,
        countInEnabled: draft.countInEnabled ?? base.countInEnabled,
        targetBpm: draft.targetBpm ?? base.targetBpm,
        ladderEnabled: draft.ladderEnabled ?? base.ladderEnabled,
        ladderStep: draft.ladderStep ?? base.ladderStep,
      };
      practiceDraftRef.current = {};
      practiceRef.current = next;
      api.setPracticeState(scoreId, next).catch(() => {
        // 落库失败静默：练习状态是尽力而为的恢复
      });
    }, 400);
  };

  const s: Score | null = score.data ?? null;

  // 要加载的资产路径：识别产物 score.xml 优先，其次原始文件（gp/musicxml）
  const assetPath = s?.musicxmlPath ?? (s?.sourceType === "gp" ? s.originalPath : null);
  const isPlayable = s?.status === "ready" && !!assetPath;

  const asset = useQuery({
    queryKey: ["asset", assetPath, loadKey],
    queryFn: () => readAssetBytes(assetPath!),
    enabled: !!assetPath,
  });

  const jobs = useQuery({
    queryKey: ["jobs", scoreId],
    queryFn: () => api.listJobs(scoreId),
    refetchInterval: s?.status === "processing" ? 1500 : false,
  });
  const runningJob = jobs.data?.find((j) => j.state === "running" || j.state === "queued");

  const recognize = useMutation({
    mutationFn: () => api.startRecognition([scoreId]),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["score", scoreId] });
      queryClient.invalidateQueries({ queryKey: ["jobs", scoreId] });
    },
  });

  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingRerecognize, setConfirmingRerecognize] = useState(false);
  const [confirmDiscardAtx, setConfirmDiscardAtx] = useState(false);

  // ---- 音符纠错编辑 ----
  // 编辑仅在 musicxmlPath 是 .xml 时可用(OMR/MusicXML 导入);.atx 走 alphaTex 校对编辑器,
  // GP 谱没有可写回的源文件。DOM(score-edit 的 ctx.doc)与 alphaTab 模型同步改,
  // journal 记 undo;保存前全谱重校验,不过不落盘。
  const [noteEditOn, setNoteEditOn] = useState(false);
  const [noteEditCtx, setNoteEditCtx] = useState<EditContext | null>(null);
  const [noteTarget, setNoteTarget] = useState<NoteTarget | null>(null);
  const noteJournalRef = useRef<JournalEntry[]>([]);
  const [noteJournalCount, setNoteJournalCount] = useState(0);
  const [confirmDiscardNoteEdits, setConfirmDiscardNoteEdits] = useState(false);
  const [savingNoteEdits, setSavingNoteEdits] = useState(false);
  const undoNoteEditRef = useRef<() => void>(() => {});

  const canNoteEdit = isPlayable && !!s?.musicxmlPath?.toLowerCase().endsWith(".xml");

  const rebuildNoteCtx = () => {
    if (!noteEditCtx) return null;
    const next = buildEditContext(noteEditCtx.doc, noteEditCtx.score);
    setNoteEditCtx(next);
    return next;
  };

  const enterNoteEdit = () => {
    const a = atApiRef.current;
    if (!asset.data || !scoreModelRef.current || !a) return;
    if (reviewJournalRef.current.length > 0) {
      showToast({ message: t("请先保存或放弃 AI 复核的修改，再进入修正模式") }, 6000);
      return;
    }
    const doc = parseScoreDocument(asset.data);
    if (!doc) {
      showToast({ message: t("无法解析 MusicXML,不能进入修正模式") }, 6000);
      return;
    }
    const ctx = buildEditContext(doc, scoreModelRef.current);
    const bad = ctx.measures.filter((m) => !m.valid).length;
    noteJournalRef.current = [];
    setNoteJournalCount(0);
    setNoteEditCtx(ctx);
    setNoteTarget(null);
    setNoteEditOn(true);
    showToast(
      {
        message: bad
          ? t("修正模式:{n} 个小节结构复杂,不可编辑,其余小节点击音符即可修正", { n: String(bad) })
          : t("修正模式:点击谱面上的音符进行修改"),
      },
      6000,
    );
  };

  const closeNoteEdit = () => {
    setNoteEditOn(false);
    setNoteEditCtx(null);
    setNoteTarget(null);
    noteJournalRef.current = [];
    setNoteJournalCount(0);
  };

  const tryExitNoteEdit = () => {
    if (noteJournalRef.current.length > 0) setConfirmDiscardNoteEdits(true);
    else closeNoteEdit();
  };

  const applyNoteOp = (entry: JournalEntry | null, failMsg: string) => {
    if (!entry) {
      showToast({ message: failMsg }, 6000);
      return;
    }
    noteJournalRef.current.push(entry);
    setNoteJournalCount(noteJournalRef.current.length);
    setNoteTarget(null); // 映射已在 op 内同步,收起浮层避免引用过期
    rebuildNoteCtx();
  };

  const shiftPitch = (semitones: number, octaves: number) => {
    if (!noteEditCtx || !noteTarget || !atApi) return;
    applyNoteOp(
      opShiftPitch(noteEditCtx, noteTarget, semitones, octaves, atApi),
      t("这个音符不能改音高"),
    );
  };
  const setDuration = (duration: model.Duration) => {
    if (!noteEditCtx || !noteTarget || !atApi) return;
    // 附点在当前拍点上切换(0↔1);三连音等复杂节奏不支持改时值
    const dots = noteTarget.beat.modelBeat?.dots === 1 ? 0 : 1;
    applyNoteOp(
      opSetDuration(noteEditCtx, noteTarget, duration, dots, atApi),
      t("这个音符不能改时值(三连音/装饰音暂不支持)"),
    );
  };
  const deleteNote = () => {
    if (!noteEditCtx || !noteTarget || !atApi) return;
    applyNoteOp(opDeleteNote(noteEditCtx, noteTarget, atApi), t("这个音符不能删除"));
  };
  const toggleRest = () => {
    if (!noteEditCtx || !noteTarget || !atApi) return;
    applyNoteOp(opToggleRest(noteEditCtx, noteTarget, atApi), t("这个拍点不能转换休止符"));
  };
  const undoNoteEdit = () => {
    if (!noteEditCtx || !atApi) return;
    const entry = noteJournalRef.current.pop();
    if (!entry) return;
    entry.undo(noteEditCtx);
    refreshScore(noteEditCtx, atApi);
    setNoteJournalCount(noteJournalRef.current.length);
    setNoteTarget(null);
    rebuildNoteCtx();
  };
  undoNoteEditRef.current = undoNoteEdit;

  // ---- AI 复核（VLM 对照原图审 OMR 结果）----
  // 与音符纠错共用 score-edit 通道，但有自己的 EditContext/journal：
  // 复核面板不开修正模式的点击选择。两条编辑通道互斥——复核有未保存修改时
  // 不许进修正模式（否则两个 doc 改同一模型，保存会互相覆盖）。
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewRunning, setReviewRunning] = useState(false);
  const [reviewProgress, setReviewProgress] = useState<{ done: number; total: number; message: string } | null>(null);
  const [reviewOutcome, setReviewOutcome] = useState<ReviewOutcome | null>(null);
  const [reviewApplied, setReviewApplied] = useState<Record<number, "ok" | string>>({});
  const [confirmDiscardReview, setConfirmDiscardReview] = useState(false);
  const [savingReview, setSavingReview] = useState(false);
  const [reviewJournalCount, setReviewJournalCount] = useState(0);
  const reviewCtxRef = useRef<EditContext | null>(null);
  const reviewJournalRef = useRef<JournalEntry[]>([]);
  const reviewAppliedRef = useRef<Record<number, "ok" | string>>({});
  const reviewUnlistenRef = useRef<(() => void) | null>(null);

  const markReviewApplied = (i: number, v: "ok" | string) => {
    reviewAppliedRef.current = { ...reviewAppliedRef.current, [i]: v };
    setReviewApplied(reviewAppliedRef.current);
  };

  const rebuildReviewCtx = () => {
    const cur = reviewCtxRef.current;
    if (!cur) return null;
    const next = buildEditContext(cur.doc, cur.score);
    reviewCtxRef.current = next;
    return next;
  };

  const cleanupReview = () => {
    reviewUnlistenRef.current?.();
    reviewUnlistenRef.current = null;
    reviewCtxRef.current = null;
    reviewJournalRef.current = [];
    reviewAppliedRef.current = {};
    setReviewJournalCount(0);
    setReviewRunning(false);
    setReviewProgress(null);
    setReviewOutcome(null);
    setReviewApplied({});
  };

  const runReview = async () => {
    if (noteEditOn) {
      showToast({ message: t("请先退出修正模式再跑 AI 复核") }, 4000);
      return;
    }
    if (!asset.data || !scoreModelRef.current || !atApi) return;
    const doc = parseScoreDocument(asset.data);
    if (!doc) {
      showToast({ message: t("无法解析 MusicXML，不能复核") }, 6000);
      return;
    }
    reviewCtxRef.current = buildEditContext(doc, scoreModelRef.current);
    reviewJournalRef.current = [];
    const xml = new XMLSerializer().serializeToString(doc);

    setReviewOpen(true);
    setReviewRunning(true);
    setReviewProgress({ done: 0, total: 0, message: t("准备复核…") });
    setReviewOutcome(null);
    setReviewApplied({});

    reviewUnlistenRef.current?.();
    reviewUnlistenRef.current = await events
      .onReviewProgress((e) => {
        if (e.scoreId === scoreId) {
          setReviewProgress({ done: e.done, total: e.total, message: e.message });
        }
      })
      .then((u) => u)
      .catch(() => null);

    try {
      const outcome = await api.reviewOmr(scoreId, xml);
      setReviewOutcome(outcome);
      if (outcome.diffs.length === 0 && outcome.warnings.length === 0) {
        showToast({ message: t("复核完成：未发现差异") });
      }
    } catch (e) {
      showToast({ message: `${t("复核失败")}:${String(e)}` }, 8000);
      setReviewOutcome({ diffs: [], bars: 0, chunks: 0, barsWithDiffs: 0, warnings: [String(e)] });
    } finally {
      setReviewRunning(false);
      setReviewProgress(null);
    }
  };

  const applyDiff = (i: number, diff: ReviewDiff) => {
    const ctx = reviewCtxRef.current;
    if (!ctx || !atApi) return;
    const res = applyReviewDiff(ctx, diff, atApi);
    if ("error" in res) {
      markReviewApplied(i, res.error);
      return;
    }
    reviewJournalRef.current.push(...res.entries);
    // 应用后映射变了（时值/删除都会改 beat 序列），必须重建 ctx 再定位下一条
    const next = rebuildReviewCtx();
    // 休止→音符的第二步：按 expected 音名校正默认音高
    if (next && diff.kind.toLowerCase().includes("note")) {
      const extra = applyExpectedPitch(next, diff, atApi);
      if (extra) {
        reviewJournalRef.current.push(extra);
        rebuildReviewCtx();
      }
    }
    setReviewJournalCount(reviewJournalRef.current.length);
    markReviewApplied(i, "ok");
  };

  const applyAllDiffs = () => {
    reviewOutcome?.diffs.forEach((d, i) => {
      if (!reviewAppliedRef.current[i]) applyDiff(i, d);
    });
  };

  const tryCloseReview = () => {
    if (reviewJournalRef.current.length > 0) setConfirmDiscardReview(true);
    else setReviewOpen(false);
  };

  const discardReview = () => {
    setConfirmDiscardReview(false);
    cleanupReview();
    setReviewOpen(false);
    setLoadKey((k) => k + 1); // 内存里的模型/DOM 已被改过，整体重载还原
  };

  const saveReview = async () => {
    const ctx = reviewCtxRef.current;
    if (!ctx || !s) return;
    setSavingReview(true);
    try {
      const res = validateAndSerialize(ctx);
      if (!res.ok) {
        showToast({ message: `${t("保存被拦截")}:${res.error}` }, 8000);
        return;
      }
      await api.saveScoreXml(scoreId, res.xml);
      cleanupReview();
      setReviewOpen(false);
      setLoadKey((k) => k + 1);
      queryClient.invalidateQueries({ queryKey: ["score", scoreId] });
      showToast({ message: t("复核修改已保存，谱面已刷新") });
    } catch (e) {
      showToast({ message: `${t("保存失败")}:${String(e)}` }, 8000);
    } finally {
      setSavingReview(false);
    }
  };

  // 修正模式快捷键:Ctrl/Cmd+Z 撤销,Esc 收起浮层
  useEffect(() => {
    if (!noteEditOn) return;
    const onKey = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const inField =
        targetEl &&
        (targetEl instanceof HTMLInputElement ||
          targetEl instanceof HTMLTextAreaElement ||
          targetEl.isContentEditable);
      if (e.key === "Escape") {
        setNoteTarget(null);
        return;
      }
      if (inField) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undoNoteEditRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [noteEditOn]);

  const saveNoteEdits = async () => {
    if (!noteEditCtx || !s) return;
    setSavingNoteEdits(true);
    try {
      const res = validateAndSerialize(noteEditCtx);
      if (!res.ok) {
        showToast({ message: `${t("保存被拦截")}:${res.error}` }, 8000);
        return;
      }
      await api.saveScoreXml(scoreId, res.xml);
      closeNoteEdit();
      setLoadKey((k) => k + 1); // 重载让播放也反映修改(render() 不重新生成 MIDI)
      queryClient.invalidateQueries({ queryKey: ["score", scoreId] });
      showToast({ message: t("修正已保存,谱面已刷新") });
    } catch (e) {
      showToast({ message: `${t("保存失败")}:${String(e)}` }, 8000);
    } finally {
      setSavingNoteEdits(false);
    }
  };

  const openMarkForBar = (bar: number) => {
    const existing = marks.data?.find((m) => m.barIndex === bar);
    setMarkEdit({
      bar,
      kind: existing?.kind ?? "hard",
      text: existing?.text ?? "",
      id: existing?.id,
    });
  };

  const onNoteMouseDown = (note: model.Note) => {
    if (marksOpen) {
      openMarkForBar(note.beat.voice.bar.index);
      return;
    }
    if (!noteEditOn || !noteEditCtx) return;
    const target = resolveNote(noteEditCtx, note);
    if (!target) {
      showToast({ message: t("该小节结构复杂,暂不支持修正") }, 4000);
      return;
    }
    setNoteTarget(target);
  };
  const onBeatMouseDown = (beat: model.Beat) => {
    // 批注模式：点小节 → 开标记编辑（与音符修正互斥，按钮上已挡）
    if (marksOpen) {
      openMarkForBar(beat.voice.bar.index);
      return;
    }
    if (!noteEditOn || !noteEditCtx) return;
    // 音符点击走 onNoteMouseDown;这里只接休止/空拍(休止转音符)
    if (beat.notes.length > 0) return;
    const target = resolveRestBeat(noteEditCtx, beat);
    if (!target) return;
    setNoteTarget(target);
  };

  // ---- 跟随练习模式（MIDI 弹到哪谱子跟到哪）----
  // 管线:Rust midir 收 note-on → midi://note 事件 → 30ms 聚簇 → FollowAligner 对齐
  // → followBeat → ScoreViewer 光标。对齐器与步序挂 ref(事件闭包跨渲染存活);
  // 谱面重载后旧 model.Beat 全部失效,onScoreLoaded 里重建。
  const [followOn, setFollowOn] = useState(false);
  const [followBeat, setFollowBeat] = useState<model.Beat | null>(null);
  const [followStatus, setFollowStatus] = useState<FollowStatus>({ state: "idle", bar: null });
  const [followScope, setFollowScope] = useState<FollowScope>("all");
  const [followStrict, setFollowStrict] = useState<"loose" | "strict">("loose");
  const [midiDevice, setMidiDevice] = useState(() => localStorage.getItem(MIDI_DEVICE_KEY) ?? "");
  const followAlignerRef = useRef<FollowAligner | null>(null);
  const followUnlistenRef = useRef<(() => void) | null>(null);
  const midiClusterRef = useRef<{ pitches: number[]; ts: number } | null>(null);
  const midiClusterTimerRef = useRef<number | undefined>(undefined);

  const staffCount = scoreModelRef.current?.tracks[0]?.staves.length ?? 0;

  const buildFollowAligner = (score: model.Score, scope: FollowScope, strict: "loose" | "strict") => {
    const steps = extractFollowSteps(score, scope);
    followAlignerRef.current = new FollowAligner(steps, strict === "strict" ? 0.75 : 0.55);
    // 光标先停在第 1 步，让用户看到起点；第一次命中后随弹奏推进
    setFollowBeat(steps[0]?.beat ?? null);
    setFollowStatus({ state: "idle", bar: steps[0]?.barIndex != null ? steps[0].barIndex + 1 : null });
    return steps.length;
  };

  // ── 等我弹（wait mode）：播放到小节边界暂停，弹出该小节 ≥N 个正确音才继续。
  // 节奏型门控（不依赖内容匹配的逐拍精确判定），超时给「继续等/降速/跳过」，绝不死锁。
  const [waitOn, setWaitOn] = useState(false);
  const waitOnRef = useRef(false);
  waitOnRef.current = waitOn;
  const waitGateRef = useRef(new WaitGate());
  const [waitPhase, setWaitPhase] = useState<"armed" | "timeout" | null>(null);
  const [waitProgress, setWaitProgress] = useState<{ got: number; need: number } | null>(null);
  const waitTimerRef = useRef<number | undefined>(undefined);
  const WAIT_TIMEOUT_MS = 20000;

  /// 小节号 → 该小节（全谱表）的音高集合；空集合的小节不设门
  const barPitchSet = (barIdx: number): Set<number> => {
    const sc = scoreModelRef.current;
    const set = new Set<number>();
    if (!sc) return set;
    for (const track of sc.tracks) {
      for (const staff of track.staves) {
        const bar = staff.bars[barIdx];
        if (!bar) continue;
        for (const v of bar.voices) {
          for (const b of v.beats) {
            for (const n of b.notes) set.add(n.realValue);
          }
        }
      }
    }
    return set;
  };

  const clearWaitTimer = () => {
    if (waitTimerRef.current !== undefined) {
      window.clearTimeout(waitTimerRef.current);
      waitTimerRef.current = undefined;
    }
  };

  const clearWaitGate = () => {
    clearWaitTimer();
    waitGateRef.current.clear();
    setWaitPhase(null);
    setWaitProgress(null);
  };

  /// 播放到新小节：设门并暂停（空小节不设门，直接过）
  const armWaitGate = (barIdx: number) => {
    if (!waitGateRef.current.arm(barIdx, barPitchSet(barIdx))) return;
    setWaitPhase("armed");
    setWaitProgress({ got: 0, need: waitGateRef.current.need });
    atApiRef.current?.pause();
    clearWaitTimer();
    waitTimerRef.current = window.setTimeout(() => setWaitPhase("timeout"), WAIT_TIMEOUT_MS);
  };

  /// 解锁：清门 + 恢复播放
  const waitUnlock = () => {
    clearWaitGate();
    atApiRef.current?.playPause();
  };

  /// 门内命中：聚簇音高 ∩ 小节音集合
  const feedWaitGate = (pitches: number[]): boolean => {
    const gate = waitGateRef.current;
    if (!gate.armed) return false;
    const r = gate.feed(pitches);
    setWaitProgress({ got: gate.got, need: gate.need });
    if (r === "unlocked") waitUnlock();
    return true; // 门开着就不喂对齐器（免得跟随光标先跑）
  };

  // 用户在门开着时手动恢复播放 → 门自动失效（不等了直接过）
  useEffect(() => {
    if (playing && waitGateRef.current.armed) clearWaitGate();
  }, [playing]);

  /// 超时面板的动作：wait=继续等（重置计时），resume=跳过/降速后恢复
  const onWaitAction = (a: "wait" | "resume") => {
    if (a === "wait") {
      setWaitPhase("armed");
      clearWaitTimer();
      waitTimerRef.current = window.setTimeout(() => setWaitPhase("timeout"), WAIT_TIMEOUT_MS);
    } else {
      waitUnlock();
    }
  };

  const stopWaitMode = () => {
    setWaitOn(false);
    clearWaitGate();
  };

  // ---- 小节批注 / 难点标记 ----
  // 批注面板开着时点谱面小节 → 编辑该小节的标记；谱面上有标记的小节贴金标。
  const [marksOpen, setMarksOpen] = useState(false);
  const [markEdit, setMarkEdit] = useState<{
    bar: number;
    kind: BarMark["kind"];
    text: string;
    id?: string;
  } | null>(null);
  const marks = useQuery({
    queryKey: ["marks", scoreId],
    queryFn: () => api.list_marks(scoreId),
  });
  /// 「只练标记段」→ PlayerBar 应用 A-B 循环（seq 递增触发）
  const [abRequest, setAbRequest] = useState<{ startTick: number; endTick: number; seq: number } | null>(null);

  const saveMark = async () => {
    if (!markEdit) return;
    try {
      await api.set_mark(scoreId, markEdit.bar, markEdit.kind, markEdit.text);
      queryClient.invalidateQueries({ queryKey: ["marks", scoreId] });
      queryClient.invalidateQueries({ queryKey: ["marksAll"] });
      setMarkEdit(null);
    } catch (e) {
      showToast({ message: String(e) }, 6000);
    }
  };
  const removeMark = async (id: string) => {
    try {
      await api.delete_mark(id);
      queryClient.invalidateQueries({ queryKey: ["marks", scoreId] });
      queryClient.invalidateQueries({ queryKey: ["marksAll"] });
      setMarkEdit(null);
    } catch (e) {
      showToast({ message: String(e) }, 6000);
    }
  };
  /// 跳到某小节（tickCache 拿小节起始 tick）
  const seekToBar = (barIdx: number) => {
    const a = atApiRef.current;
    const mb = scoreModelRef.current?.masterBars[barIdx];
    if (!a?.player || !mb) return;
    try {
      const start = a.tickCache?.getMasterBar(mb)?.start;
      if (start != null) a.player.tickPosition = start;
    } catch {
      // tickCache 未就绪不跳
    }
  };
  /// 只练标记段落：A-B 循环 = 最早~最晚标记小节
  const practiceMarkedBars = () => {
    const bars = marks.data ?? [];
    if (bars.length === 0) {
      showToast({ message: t("还没有标记——先点谱面小节打标") }, 4000);
      return;
    }
    const a = atApiRef.current;
    const sc = scoreModelRef.current;
    if (!a?.tickCache || !sc) return;
    const lo = Math.min(...bars.map((m) => m.barIndex));
    const hi = Math.max(...bars.map((m) => m.barIndex));
    try {
      const start = a.tickCache.getMasterBar(sc.masterBars[lo]).start;
      const end = a.tickCache.getMasterBar(sc.masterBars[hi]).end;
      setAbRequest({ startTick: start, endTick: end, seq: Date.now() });
      showToast({ message: t("已循环标记段：第 {a}–{b} 小节", { a: String(lo + 1), b: String(hi + 1) }) }, 4000);
    } catch {
      showToast({ message: t("小节刻度未就绪") }, 4000);
    }
  };

  const flushMidiCluster = () => {
    if (midiClusterTimerRef.current !== undefined) {
      window.clearTimeout(midiClusterTimerRef.current);
      midiClusterTimerRef.current = undefined;
    }
    const cluster = midiClusterRef.current;
    midiClusterRef.current = null;
    // 等我弹的门先吃聚簇
    if (cluster && feedWaitGate(cluster.pitches)) return;
    const aligner = followAlignerRef.current;
    if (!cluster || !aligner) return;
    aligner.feed(cluster.pitches);
    const st = aligner.status();
    setFollowStatus(st);
    if (st.state === "aligned" || st.state === "drift") {
      const step = aligner.currentStep();
      // 命中后光标指向刚弹完的下一步内容;漂移时停在当前位置等待重锚定
      setFollowBeat(step?.beat ?? null);
    }
  };

  const onMidiNote = (e: MidiNoteEvent) => {
    const now = performance.now();
    const cluster = midiClusterRef.current;
    if (cluster && now - cluster.ts <= CLUSTER_WINDOW_MS) {
      cluster.pitches.push(e.pitch);
    } else {
      flushMidiCluster();
      midiClusterRef.current = { pitches: [e.pitch], ts: now };
    }
    if (midiClusterTimerRef.current === undefined) {
      midiClusterTimerRef.current = window.setTimeout(flushMidiCluster, CLUSTER_WINDOW_MS + 15);
    }
  };

  /// MIDI 监听 + 事件订阅（跟随与等我弹共用；已订阅则幂等返回 true）
  const ensureMidiListener = async (): Promise<boolean> => {
    if (followUnlistenRef.current) return true;
    let device = midiDevice;
    if (!device) {
      const ports = await api.listMidiInputs().catch(() => [] as string[]);
      device = ports[0] ?? "";
      setMidiDevice(device);
    }
    if (!device) {
      showToast({ message: t("没有找到 MIDI 输入设备——请确认键盘已连接或配对") }, 6000);
      return false;
    }
    try {
      await api.startMidiListener(device);
    } catch (e) {
      showToast({ message: String(e) }, 6000);
      return false;
    }
    localStorage.setItem(MIDI_DEVICE_KEY, device);
    const unNote = await events.onMidiNote(onMidiNote);
    const unStatus = await events.onMidiStatus((s) => {
      if (!s.connected) showToast({ message: t("MIDI 设备已断开，跟随暂停") }, 6000);
    });
    followUnlistenRef.current = () => {
      unNote();
      unStatus();
    };
    return true;
  };

  const releaseMidiListener = () => {
    followUnlistenRef.current?.();
    followUnlistenRef.current = null;
    api.stopMidiListener().catch(() => {});
  };

  const toggleFollow = async () => {
    if (followOn) {
      setFollowOn(false);
      followAlignerRef.current = null;
      setFollowBeat(null);
      setFollowStatus({ state: "idle", bar: null });
      if (!waitOnRef.current) releaseMidiListener();
      return;
    }
    if (!scoreModelRef.current || !isPlayable) return;
    const count = buildFollowAligner(scoreModelRef.current, followScope, followStrict);
    if (count === 0) {
      showToast({ message: t("这首谱没有可跟随的音符") }, 6000);
      return;
    }
    if (!(await ensureMidiListener())) return;
    setFollowOn(true);
  };

  const toggleWait = async () => {
    if (waitOn) {
      stopWaitMode();
      if (!followOn) releaseMidiListener();
      return;
    }
    if (!scoreModelRef.current || !isPlayable) return;
    if (!(await ensureMidiListener())) return;
    setWaitOn(true);
    showToast({ message: t("等我弹已开：播放到每小节会停下，弹对再继续") }, 5000);
  };

  const changeFollowScope = (scope: FollowScope) => {
    setFollowScope(scope);
    if (followOn && scoreModelRef.current) buildFollowAligner(scoreModelRef.current, scope, followStrict);
  };
  const changeFollowStrict = (mode: "loose" | "strict") => {
    setFollowStrict(mode);
    if (followOn && scoreModelRef.current) buildFollowAligner(scoreModelRef.current, followScope, mode);
  };
  const changeMidiDevice = async (device: string) => {
    setMidiDevice(device);
    if (device) localStorage.setItem(MIDI_DEVICE_KEY, device);
    if (followOn && device) {
      try {
        await api.startMidiListener(device);
      } catch (e) {
        showToast({ message: String(e) }, 6000);
      }
    }
  };

  const followReanchor = (beat: model.Beat) => {
    const aligner = followAlignerRef.current;
    if (!aligner) return;
    aligner.resetToBar(beat.voice.bar.index);
    const step = aligner.currentStep();
    setFollowBeat(step?.beat ?? beat);
    setFollowStatus(aligner.status());
  };

  // 卸载时停 MIDI 监听（谱面重载走 onScoreLoaded 重建，不动监听）
  useEffect(
    () => () => {
      followUnlistenRef.current?.();
      if (midiClusterTimerRef.current !== undefined) window.clearTimeout(midiClusterTimerRef.current);
      if (waitTimerRef.current !== undefined) window.clearTimeout(waitTimerRef.current);
      api.stopMidiListener().catch(() => {});
    },
    [],
  );

  // 跟随练习同样计入练习时长（无速度概念，不记 bpm）
  const followSecondsRef = useRef(0);
  useEffect(() => {
    if (!followOn) return;
    const t = window.setInterval(() => {
      followSecondsRef.current += 5;
      if (followSecondsRef.current >= 30) {
        api.add_practice_time(scoreId, followSecondsRef.current).catch(() => {});
        followSecondsRef.current = 0;
      }
    }, 5000);
    return () => {
      window.clearInterval(t);
      if (followSecondsRef.current >= 5) {
        api.add_practice_time(scoreId, followSecondsRef.current).catch(() => {});
        followSecondsRef.current = 0;
      }
    };
  }, [followOn, scoreId]);


  const saveMeta = useMutation({
    mutationFn: async () => {
      await api.updateScore(
        scoreId,
        draft.title || s?.title || "未命名",
        draft.composer || undefined,
        draft.instrument,
        normalizeReferenceUrl(draft.referenceUrl) ?? undefined,
      );
      // 标签:顿号/逗号/空格分隔
      await api.set_score_tags(
        scoreId,
        draft.tags.split(/[,，、\s]+/).filter(Boolean),
      );
    },
    onSuccess: () => {
      setEditing(false);
      queryClient.invalidateQueries({ queryKey: ["score", scoreId] });
      queryClient.invalidateQueries({ queryKey: ["scores"] });
    },
  });

  const exportMidi = async () => {
    const score = scoreModelRef.current;
    if (!score) return;
    const midiFile = new midi.MidiFile();
    const handler = new midi.AlphaSynthMidiFileHandler(midiFile);
    const generator = new midi.MidiFileGenerator(score, null, handler);
    generator.generate();
    const bytes = midiFile.toBinary();
    const target = await api.pickSavePath(`${safeName(s?.title ?? "score")}.mid`, "mid");
    if (target) {
      await api.writeExportBytes(target, bytes);
    }
  };

  /// 导出 WAV/MP3：alphaTab exportAudio 分块渲染 → 拼接 → 16-bit PCM WAV
  /// （MP3 再走 ffmpeg.wasm libmp3lame）。
  /// 跟随当前移调 / 音量 / 节拍器 / 静音 / A-B 段设置；播放器自身速度不参与离线渲染（导出为原速）。
  const exportAudio = async (format: "wav" | "mp3") => {
    const a = atApiRef.current;
    const player = a?.player;
    if (!a || !player || audioPct !== null || audioEncoding) return;
    a.pause();
    setAudioPct(0);
    try {
      const opts = new synth.AudioExportOptions();
      opts.sampleRate = 44100;
      opts.masterVolume = player.masterVolume;
      opts.metronomeVolume = player.metronomeVolume;
      if (player.playbackRange) opts.playbackRange = player.playbackRange;
      const semis = transposeRef.current;
      if (semis !== 0) {
        const map = new Map<number, number>();
        for (const { track } of tracks) {
          const ch = track.playbackInfo.primaryChannel;
          if (ch != null && ch !== 9) map.set(track.index, semis);
        }
        opts.trackTranspositionPitches = map;
      }
      const vols = new Map<number, number>();
      for (const { track, muted } of tracks) if (muted) vols.set(track.index, 0);
      if (vols.size > 0) opts.trackVolume = vols;

      const exporter = await a.exportAudio(opts);
      const chunks: Float32Array[] = [];
      let total = 0;
      let endMs = 0;
      for (;;) {
        const c = await exporter.render(1000);
        if (!c) break;
        chunks.push(c.samples);
        total += c.samples.length;
        endMs = c.endTime;
        setAudioPct(Math.min(99, Math.round((c.currentTime / Math.max(1, c.endTime)) * 100)));
      }
      exporter.destroy();
      if (total === 0) {
        showToast({ message: t("音频导出失败：没有渲染出任何采样") });
        return;
      }
      const samples = new Float32Array(total);
      let off = 0;
      for (const c of chunks) {
        samples.set(c, off);
        off += c.length;
      }
      const wav = encodeWav(samples, opts.sampleRate);
      let bytes: Uint8Array = wav;
      if (format === "mp3") {
        setAudioEncoding(true);
        try {
          bytes = await wavToMp3(wav, (r) =>
            setAudioPct(Math.min(99, Math.round(r * 100))),
          );
        } finally {
          setAudioEncoding(false);
        }
      }
      const target = await api.pickSavePath(`${safeName(s?.title ?? "score")}.${format}`, format);
      if (target) {
        await api.writeExportBytes(target, bytes);
        showToast({
          message: t("音频已导出") + ` · ${(endMs / 1000).toFixed(1)}s → ${target.split("/").pop()}`,
        });
      }
    } catch (e) {
      showToast({ message: t("音频导出失败") + `：${e instanceof Error ? e.message : e}` });
    } finally {
      setAudioPct(null);
    }
  };

  const exportSource = async () => {
    if (!s) return;
    // 扩展名按实际落盘文件推导:六线谱 AI 转录产物是 .atx(alphaTex),此前一律 .xml 会导出错误后缀
    const ext = s.sourceType === "gp" ? "gp" : s.musicxmlPath?.toLowerCase().endsWith(".atx") ? "atx" : "xml";
    const target = await api.pickSavePath(`${safeName(s.title)}.${ext}`, ext);
    if (target) {
      await api.exportScoreSource(s.id, target);
    }
  };

  /// 导出谱面打印版:收集渲染好的 SVG → 独立 HTML(每页一版式)→ 数据目录 exports/,浏览器打开后 ⌘P
  const exportPrint = async () => {
    if (!s) return;
    const svgs = viewerRef.current?.querySelectorAll("svg");
    if (!svgs || svgs.length === 0) {
      showToast({ message: t("谱面还没渲染完成,稍后再试") });
      return;
    }
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const body = Array.from(svgs)
      .map((svg) => svg.outerHTML)
      .join("\n");
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(s.title)} · 打印版</title>
<style>
@page { margin: 12mm }
body { margin: 0; background: #fff; font-family: Georgia, "Songti SC", serif; }
h1 { text-align: center; font-size: 20px; font-weight: 700; margin: 8px 0 4px; }
.sub { text-align: center; color: #666; font-size: 13px; margin: 0 0 20px; }
svg { display: block; margin: 0 auto; max-width: 100%; height: auto; break-after: page; page-break-after: always; }
</style></head><body>
<h1>${esc(s.title)}</h1>
<p class="sub">${esc(s.composer ?? "")} ScanScore 打印版</p>
${body}
</body></html>`;
    const path = await api.exportPrintHtml(scoreId, s.title, html);
    await api.openScoreAsset(path);
    showToast({ message: t("打印版已在浏览器打开,⌘P 即可打印") });
  };

  const [showAtxEditor, setShowAtxEditor] = useState(false);
  const [atxDraft, setAtxDraft] = useState("");
  const [atxMsg, setAtxMsg] = useState<string | null>(null);
  const [atxPageIndex, setAtxPageIndex] = useState(0);
  const [atxSync, setAtxSync] = useState(true);
  const [atxImageUrl, setAtxImageUrl] = useState<string | null>(null);
  const [atxCaretBar, setAtxCaretBar] = useState(0);
  const [atxJumpTo, setAtxJumpTo] = useState("");
  const atxTextRef = useRef<HTMLTextAreaElement>(null);
  const atxImgRef = useRef<HTMLDivElement>(null);
  const atxSyncing = useRef(false);
  const editorPages = s?.pages.length ? s.pages : s?.originalPath ? [s.originalPath] : [];
  const atxBarCount = Math.max(1, (atxDraft.match(/\|/g) || []).length);
  // 编辑器脏检查：取消/Esc 不得静默丢弃用户改过的草稿
  const atxBaseline = useRef("");
  const atxDirty = atxDraft !== atxBaseline.current;
  const closeAtxEditor = () => {
    if (atxDirty) setConfirmDiscardAtx(true);
    else setShowAtxEditor(false);
  };

  // 校对编辑器的原图页
  useEffect(() => {
    if (!showAtxEditor) return;
    const path = editorPages.length
      ? (editorPages[Math.min(atxPageIndex, editorPages.length - 1)] ?? null)
      : null;
    if (!path) {
      setAtxImageUrl(null);
      return;
    }
    let url: string | null = null;
    api
      .readScoreAsset(path)
      .then((bytes) => {
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        setAtxImageUrl(url);
      })
      .catch(() => setAtxImageUrl(null));
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAtxEditor, atxPageIndex]);

  // 滚动同步（比例映射，双向；用标记防循环）
  const syncScroll = (source: "text" | "img", el: HTMLTextAreaElement | HTMLDivElement) => {
    if (!atxSync || atxSyncing.current) return;
    const maxSelf = el.scrollHeight - el.clientHeight;
    if (maxSelf <= 0) return;
    const ratio = el.scrollTop / maxSelf;
    atxSyncing.current = true;
    if (source === "text" && atxImgRef.current) {
      const img = atxImgRef.current;
      img.scrollTop = ratio * (img.scrollHeight - img.clientHeight);
    } else if (source === "img" && atxTextRef.current) {
      const tx = atxTextRef.current;
      tx.scrollTop = ratio * (tx.scrollHeight - tx.clientHeight);
    }
    requestAnimationFrame(() => {
      atxSyncing.current = false;
    });
  };

  // 小节跳转：移动光标到第 n 小节起始并滚动编辑区
  const goToBar = (n: number) => {
    if (!Number.isFinite(n) || n < 1 || !atxTextRef.current) return;
    let offset = 0;
    let seen = 1;
    if (n > 1) {
      const text = atxDraft;
      let idx = -1;
      for (let k = 0; k < n - 1; k++) {
        idx = text.indexOf("|", idx + 1);
        if (idx === -1) break;
        seen = k + 2;
      }
      offset = idx === -1 ? text.length : idx + 2;
    }
    const line = atxDraft.slice(0, Math.min(offset, atxDraft.length)).split("\n").length - 1;
    atxTextRef.current.focus();
    atxTextRef.current.setSelectionRange(Math.min(offset, atxDraft.length), Math.min(offset, atxDraft.length));
    atxTextRef.current.scrollTop = Math.max(0, line * 16 - 40);
    setAtxCaretBar(seen);
  };

  // 原图点击定位小节:谱线行聚类找系统 + 带内竖线找小节线;
  // 小节数按均匀分布估(每系统 = ceil(总小节/系统数)),估偏了在跳转框里手调。
  const atxSystemsRef = useRef<{ src: string; systems: SheetSystem[] } | null>(null);
  const [atxAnalyzing, setAtxAnalyzing] = useState(false);
  const estimateBarFromClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    const src = atxImageUrl;
    if (!src) return;
    let systems = atxSystemsRef.current?.src === src ? atxSystemsRef.current.systems : null;
    if (!systems) {
      setAtxAnalyzing(true);
      try {
        const img = new Image();
        img.src = src;
        await img.decode();
        systems = analyzeSheetLayout(img);
        atxSystemsRef.current = { src, systems: systems ?? [] };
      } catch {
        systems = null;
      } finally {
        setAtxAnalyzing(false);
      }
      if (!systems || systems.length === 0) {
        showToast({ message: t("这张图没分析出谱线系统,无法点击定位") }, 4000);
        return;
      }
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * e.currentTarget.naturalWidth;
    const y = ((e.clientY - rect.top) / rect.height) * e.currentTarget.naturalHeight;
    let sysIdx = systems.findIndex((sys) => y >= sys.top - 14 && y <= sys.bottom + 14);
    if (sysIdx < 0) {
      sysIdx = 0;
      let best = Infinity;
      systems.forEach((sys, i) => {
        const d = Math.abs(y - (sys.top + sys.bottom) / 2);
        if (d < best) {
          best = d;
          sysIdx = i;
        }
      });
    }
    const sys = systems[sysIdx];
    const internal = sys.barlines.filter((bx) => bx < x);
    const barInSystem = Math.max(0, internal.length - 1); // 扣掉系统起始线
    const per = Math.ceil(atxBarCount / systems.length);
    const guess = Math.max(1, Math.min(atxBarCount, sysIdx * per + barInSystem + 1));
    setAtxJumpTo(String(guess));
    goToBar(guess);
  };

  // 识别产物路径变化 → 强制刷新资产并重载
  const prevMxlRef = useRef<string | null>(null);
  useEffect(() => {
    if (s?.musicxmlPath && s.musicxmlPath !== prevMxlRef.current) {
      prevMxlRef.current = s.musicxmlPath;
      setLoadKey((k) => k + 1);
    }
    if (!s?.musicxmlPath) prevMxlRef.current = null;
  }, [s?.musicxmlPath]);

  const canRecognize =
    s && (s.sourceType === "pdf" || s.sourceType === "png" || s.sourceType === "jpg");

  const statusText = useMemo(() => {
    if (!s) return "";
    switch (s.status) {
      case "imported":
        return t("待识别：导入的扫描件尚未进行光学识别");
      case "processing":
        return t("识别中… {p}% {msg}", {
          p: runningJob ? runningJob.progress : "",
          msg: runningJob?.message ?? "",
        });
      case "ready":
        return t("可播放");
      case "failed":
        return t("识别失败：{e}", { e: s.errorMessage ?? t("未知错误") });
    }
  }, [s, runningJob, t]);

  // 原图对照（pdf/png 源；多页合并曲谱支持翻页）
  const [originalUrl, setOriginalUrl] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [logText, setLogText] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);

  // 键盘层：Space 播放/暂停、←/→ ±5s、Esc 逐层退出（模态 → 编辑态）
  const positionRef = useRef(position);
  positionRef.current = position;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showAtxEditor) setShowAtxEditor(false);
        else if (showLog) setShowLog(false);
        else if (editing) setEditing(false);
        return;
      }
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t instanceof HTMLInputElement ||
          t instanceof HTMLTextAreaElement ||
          t instanceof HTMLSelectElement ||
          t.isContentEditable)
      ) {
        return;
      }
      if (!isPlayable || !atApi?.player) return;
      // 进度条滑杆有自己的方向键处理，全局层不重复响应
      if (t?.getAttribute?.("role") === "slider") return;
      if (e.key === " ") {
        e.preventDefault();
        if (playing) atApi.pause();
        else atApi.play();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const { currentTimeMs, endTimeMs } = positionRef.current;
        const end = endTimeMs > 0 ? endTimeMs : 1;
        const next = Math.min(end, Math.max(0, currentTimeMs + (e.key === "ArrowRight" ? 5000 : -5000)));
        atApi.player.tickPosition = Math.round((next / end) * atApi.endTick);
      } else if (/^[1-9]$/.test(e.key)) {
        // 数字键跳小节:第 n 小节起点(谱面通常不超过 9 小节一屏,配合 Shift+滚轮/拖动够用)
        const bar = atApi.score?.masterBars[Number(e.key) - 1];
        if (bar) {
          e.preventDefault();
          atApi.player.tickPosition = bar.start;
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [atApi, playing, isPlayable, showAtxEditor, showLog, editing]);

  // 练习时长追踪:真正播放时累计,每 30 秒落一条 practice_log;暂停/离开把 ≥5 秒的尾巴也落掉。
  // 速度爬梯:落日志时带上当前有效 BPM(曲子基准速度 × 播放倍率)和生效的循环段落(按段归因)
  const playedSecondsRef = useRef(0);
  const activeSegmentRef = useRef<string | null>(null);
  const onActiveSegmentChange = (id: string | null) => {
    activeSegmentRef.current = id;
  };
  useEffect(() => {
    if (!playing || !isPlayable) return;
    const logPractice = () => {
      const tempo = scoreModelRef.current?.tempo;
      const speed = practiceRef.current?.speed ?? 1;
      const bpm = tempo && tempo > 0 ? Math.round(tempo * speed) : null;
      api
        .add_practice_time(scoreId, playedSecondsRef.current, bpm ?? undefined, activeSegmentRef.current ?? undefined)
        .catch(() => {});
      playedSecondsRef.current = 0;
    };
    const t = window.setInterval(() => {
      playedSecondsRef.current += 5;
      if (playedSecondsRef.current >= 30) {
        logPractice();
      }
    }, 5000);
    return () => {
      window.clearInterval(t);
      if (playedSecondsRef.current >= 5) {
        logPractice();
      }
    };
  }, [playing, isPlayable, scoreId]);
  const pages = s?.pages ?? [];
  const originalAssetPath = pages[0] ?? s?.originalPath ?? null;
  useEffect(() => {
    if (!originalAssetPath || !["png", "jpg", "pdf"].includes(s?.sourceType ?? "")) return;
    let url: string | null = null;
    api
      .readScoreAsset(originalAssetPath)
      .then((bytes) => {
        const lower = originalAssetPath.toLowerCase();
        const mime = lower.endsWith(".pdf")
          ? "application/pdf"
          : lower.endsWith(".jpg") || lower.endsWith(".jpeg")
            ? "image/jpeg"
            : "image/png";
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        setOriginalUrl(url);
      })
      .catch(() => setOriginalUrl(null));
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [originalAssetPath, s?.sourceType]);

  const atxDialogRef = useDialog(showAtxEditor, closeAtxEditor);
  const logDialogRef = useDialog(showLog, () => setShowLog(false));

  const scaleValue = scale ?? 1;
  const overflowItems = [
    ...(isPlayable
      ? [{ label: t("导出打印页"), onClick: () => exportPrint() }]
      : []),
    ...(s?.musicxmlPath?.endsWith(".atx")
      ? [
          {
            label: "编辑谱",
            onClick: async () => {
              const bytes = await readAssetBytes(s.musicxmlPath!);
              const text = new TextDecoder().decode(bytes);
              setAtxDraft(text);
              atxBaseline.current = text;
              setAtxMsg(null);
              setAtxPageIndex(0);
              setShowAtxEditor(true);
            },
          },
        ]
      : []),
    ...(jobs.data && jobs.data.length > 0
      ? [
          {
            label: t("日志"),
            onClick: async () => {
              const last = jobs.data![0];
              const log = await api.readJobLog(last.id);
              setLogText(log ?? t("（该任务无日志记录）"));
              setShowLog(true);
            },
          },
        ]
      : []),
    ...(s?.status === "failed" && (s.errorMessage ?? "").includes("六线谱")
      ? [
          {
            label: t("找 Guitar Pro 版本 ↗"),
            onClick: () =>
              openUrl(
                `https://www.songsterr.com/a/wa/search?pattern=${encodeURIComponent(s.title)}`,
              ),
          },
        ]
      : []),
    {
      label: t("删除曲谱"),
      danger: true,
      onClick: () => setConfirmingDelete(true),
    },
  ];
  // 加入歌单:每个现有歌单一个入口(新建在歌单页做)
  const playlists = useQuery({
    queryKey: ["playlists"],
    queryFn: () => api.list_playlists(),
  });
  for (const p of playlists.data ?? []) {
    overflowItems.unshift({
      label: t("加入歌单 · {t}", { t: p.name }),
      onClick: async () => {
        await api.add_to_playlist(p.id, scoreId);
        queryClient.invalidateQueries({ queryKey: ["playlists"] });
        showToast({ message: t("已加入歌单「{t}」", { t: p.name }) });
      },
    });
  }

  return (
    <div className={`flex h-full flex-col bg-paper ${night ? "night" : ""}`}>
      <header className="flex items-center gap-3 border-b border-hair px-5 py-3">
        <button
          onClick={openLibrary}
          className="shrink-0 whitespace-nowrap rounded-lg border border-hair-strong px-2.5 py-1.5 text-sm text-bind/80 hover:bg-paper-dim"
        >
          {t("← 曲库")}
        </button>
        {editing ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <input
              value={draft.title}
              onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveMeta.mutate();
              }}
              placeholder={t("标题")}
              aria-label={t("标题")}
              className="w-48 rounded-lg border border-hair-strong bg-paper-bright px-2 py-1 text-sm text-bind outline-none focus:border-ink"
            />
            <input
              value={draft.composer}
              onChange={(e) => setDraft((d) => ({ ...d, composer: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveMeta.mutate();
              }}
              placeholder={t("作曲者")}
              aria-label={t("作曲者")}
              className="w-36 rounded-lg border border-hair-strong bg-paper-bright px-2 py-1 text-sm text-bind outline-none focus:border-ink"
            />
            <input
              value={draft.tags}
              onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveMeta.mutate();
              }}
              placeholder={t("标签（顿号分隔）")}
              aria-label={t("标签")}
              className="w-40 rounded-lg border border-hair-strong bg-paper-bright px-2 py-1 text-sm text-bind outline-none placeholder:text-bind/40 focus:border-ink"
            />
            <input
              value={draft.referenceUrl}
              onChange={(e) => setDraft((d) => ({ ...d, referenceUrl: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveMeta.mutate();
              }}
              placeholder={t("参考链接（YouTube/B站）")}
              aria-label={t("参考链接")}
              className="w-48 rounded-lg border border-hair-strong bg-paper-bright px-2 py-1 text-sm text-bind outline-none placeholder:text-bind/40 focus:border-ink"
            />
            <select
              value={draft.instrument}
              onChange={(e) => setDraft((d) => ({ ...d, instrument: e.target.value }))}
              aria-label="乐器"
              className="rounded-lg border border-hair-strong bg-paper-bright px-1 py-1 text-sm text-bind"
            >
              <option value="piano">{t("钢琴")}</option>
              <option value="guitar">{t("吉他")}</option>
              <option value="other">{t("其他")}</option>
            </select>
            <button
              onClick={() => saveMeta.mutate()}
              className="rounded-lg bg-ink px-3 py-1 text-sm font-semibold text-paper hover:bg-ink-bright"
            >
              保存
            </button>
            <button
              onClick={() => setEditing(false)}
              className="rounded-lg border border-hair-strong px-3 py-1 text-sm text-bind/70"
            >
              {t("取消")}
            </button>
          </div>
        ) : (
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="truncate font-disp text-lg font-black text-bind" title={s?.title}>
                {s?.title ?? "…"}
              </div>
              {s && (
                <button
                  onClick={() => {
                    setDraft({
                      title: s.title,
                      composer: s.composer ?? "",
                      instrument: s.instrument,
                      tags: s.tags.join("、"),
                      referenceUrl: s.referenceUrl ?? "",
                    });
                    setEditing(true);
                  }}
                  className="text-xs text-bind/40 transition hover:text-ink"
                  title={t("编辑信息")}
                  aria-label={t("编辑信息")}
                >
                  <IconEdit size={13} />
                </button>
              )}
            </div>
            <div className="truncate text-xs text-bind/60 select-text">
              {s ? `${INSTRUMENT_LABEL[s.instrument] ?? "其他"} · ` : ""}
              {s?.composer ? `${s.composer} · ` : ""}
              {statusText}
              {s?.tags?.length ? ` · ${s.tags.map((t) => `#${t}`).join(" ")}` : ""}
            </div>
            {s?.referenceUrl && (
              <button
                onClick={() =>
                  openUrl(normalizeReferenceUrl(s.referenceUrl!) ?? s.referenceUrl!).catch(
                    (e) => showToast({ message: String(e) }, 6000),
                  )
                }
                className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate text-xs text-ink/70 underline decoration-hair-strong underline-offset-2 hover:text-ink"
                title={s.referenceUrl}
              >
                <span className="truncate">{s.referenceUrl.replace(/^https?:\/\//, "")}</span>
                <span aria-hidden>↗</span>
              </button>
            )}
          </div>
        )}
        <div className="flex-1" />
        {/* 次级簇（内距 8px），识别主按钮独立在簇外 12px */}
        <div className="flex items-center gap-2">
          {/* 夜间看谱：环境需求是「此刻」的，必须一眼可切；放在头部而不是查看器悬浮簇，
              未识别/识别失败的暗场页面里也要能切回日间 */}
          <button
            onClick={toggleNight}
            aria-label={night ? t("切换到日间看谱") : t("切换到夜间看谱")}
            title={t("夜间看谱")}
            className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-sm ${
              night
                ? "border-ink/50 bg-ink/10 font-semibold text-ink"
                : "border-hair-strong text-bind/80 hover:bg-paper-dim"
            }`}
          >
            {night ? <IconSun size={13} /> : <IconMoon size={13} />}
            {night ? t("日间") : t("夜间")}
          </button>
          {originalUrl && (
            <OriginalMenu
              active={showOriginal}
              onToggle={() => setShowOriginal((v) => !v)}
              onOpenWindow={() =>
                openOriginalWindow(scoreId, s?.title ?? "").catch((e) => showToast({ message: String(e) }, 6000))
              }
              onOpenExternal={() => {
                if (!originalAssetPath) return;
                api.openScoreAsset(originalAssetPath).catch((e) => {
                  showToast({ message: String(e) }, 6000);
                });
              }}
            />
          )}
          {canNoteEdit && (
            <button
              onClick={() => (noteEditOn ? tryExitNoteEdit() : enterNoteEdit())}
              aria-pressed={noteEditOn}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-sm ${
                noteEditOn
                  ? "border-ink/50 bg-ink/10 font-semibold text-ink"
                  : "border-hair-strong text-bind/80 hover:bg-paper-dim"
              }`}
            >
              <IconEdit size={13} />
              {noteEditOn ? t("退出修正") : t("修正音符")}
            </button>
          )}
          {canNoteEdit && s?.originalPath && (
            <button
              onClick={() => (reviewOpen ? setReviewOpen(false) : setReviewOpen(true))}
              disabled={noteEditOn || reviewRunning}
              aria-pressed={reviewOpen}
              title={t("让 AI 对照原图复核识别结果")}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-sm disabled:opacity-50 ${
                reviewOpen
                  ? "border-ink/50 bg-ink/10 font-semibold text-ink"
                  : "border-hair-strong text-bind/80 hover:bg-paper-dim"
              }`}
            >
              {t("AI 复核")}
              {reviewRunning ? "…" : reviewJournalCount > 0 ? " •" : ""}
            </button>
          )}
          {isPlayable && (
            <button
              onClick={() => {
                if (noteEditOn) {
                  showToast({ message: t("请先退出修正模式再批注") }, 4000);
                  return;
                }
                setMarksOpen((v) => !v);
                setMarkEdit(null);
              }}
              aria-pressed={marksOpen}
              title={t("小节批注：点谱面打标记（难点/备注/目标）")}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-sm ${
                marksOpen
                  ? "border-ink/50 bg-ink/10 font-semibold text-ink"
                  : "border-hair-strong text-bind/80 hover:bg-paper-dim"
              }`}
            >
              {t("批注")}
              {(marks.data?.length ?? 0) > 0 ? ` ${marks.data!.length}` : ""}
            </button>
          )}
          {isPlayable && (
            <ExportMenu
              onMidi={() => exportMidi()}
              onAudio={exportAudio}
              audioPct={audioPct}
              audioEncoding={audioEncoding}
              onSource={() => exportSource()}
              sourceLabel={
                s?.sourceType === "gp"
                  ? t("导出 Guitar Pro 文件")
                  : s?.musicxmlPath?.toLowerCase().endsWith(".atx")
                    ? t("导出 alphaTex")
                    : t("导出 MusicXML")
              }
            />
          )}
          <OverflowMenu items={overflowItems} />
        </div>
        {canRecognize && (
          <button
            onClick={() => {
              // 已有用户校对/手改的谱文时，重识别会覆盖它——先确认
              if (s?.musicxmlPath?.endsWith(".atx") || s?.hasEdits) setConfirmingRerecognize(true);
              else recognize.mutate();
            }}
            disabled={s?.status === "processing"}
            className="shrink-0 whitespace-nowrap rounded-lg bg-ink px-3 py-1.5 text-sm font-semibold text-paper hover:bg-ink-bright disabled:opacity-50"
          >
            {s?.status === "processing"
              ? t("识别中…")
              : s?.status === "imported"
                ? t("开始识别")
                : t("重新识别")}
          </button>
        )}
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        {isPlayable ? (
          asset.isError ? (
            <div className="grid flex-1 place-items-center text-sm text-spot-fail">
              {t("乐谱文件读取失败")}
            </div>
          ) : !asset.data ? (
            <div className="grid flex-1 place-items-center text-sm text-bind/55">{t("加载乐谱…")}</div>
          ) : (
            <div ref={viewerRef} className="contents">
            <ScoreViewer
              key={`${assetPath}-${loadKey}`}
              data={asset.data}
              night={night}
              markedBars={marks.data}
              loopActive={loopActive}
              follow={follow}
              followBeat={followOn ? followBeat : null}
              followReanchor={followOn ? followReanchor : undefined}
              onReady={(a) => {
                atApiRef.current = a;
                setAtApi(a);
              }}
              callbacks={{
                onScoreLoaded: (score, trackInfos) => {
                  scoreModelRef.current = score;
                  setTracks(trackInfos.map(({ name, track }) => ({ track, name, muted: false })));
                  // 跟随模式开着时谱面重载：旧 model.Beat 全部失效，重建对齐器
                  if (followOn && followAlignerRef.current) {
                    buildFollowAligner(score, followScope, followStrict);
                  }
                  // 恢复练习状态（A-B 按 endTick 校验：重新识别后 tick 失效则跳过）
                  const p = practiceRef.current;
                  const a = atApiRef.current;
                  if (a?.player && p) {
                    try {
                      applyAudioSettings(a, p);
                      if (p.layout === "horizontal") {
                        a.settings.display.layoutMode = LayoutMode.Horizontal;
                        a.updateSettings();
                        a.render();
                        setLayout("horizontal");
                      }
                      if (Math.abs(p.scale - 1) > 1e-6) {
                        a.settings.display.scale = p.scale;
                        a.updateSettings();
                        a.render();
                        setScale(p.scale);
                      }
                      if (p.abStart != null && p.abEnd != null && p.abEnd <= a.endTick) {
                        a.player.playbackRange = { startTick: p.abStart, endTick: p.abEnd };
                        a.player.isLooping = p.loopEnabled;
                      }
                    } catch {
                      // 状态恢复失败不阻断播放
                    }
                  }
                },
                onPlayerState: setPlaying,
                onPosition: (currentTimeMs, endTimeMs, currentTick) => {
                  setPosition({ currentTimeMs, endTimeMs, currentTick });
                  // tick → 当前小节（tickCache 处理重复/跳转）；只在小节变化时 setState
                  const a = atApiRef.current;
                  const sc = scoreModelRef.current;
                  if (!a || !sc) return;
                  try {
                    const hit = a.tickCache?.findBeat(
                      new Set(sc.tracks.map((_, i) => i)),
                      currentTick,
                    );
                    const bar = hit?.beat?.voice?.bar?.masterBar?.index ?? null;
                    if (bar !== currentBarRef.current) {
                      currentBarRef.current = bar;
                      setCurrentBar(bar);
                      // 等我弹：小节边界设门 + 暂停（gate 已有值说明还在等，别覆盖）
                      if (waitOnRef.current && bar != null && !waitGateRef.current.armed) {
                        armWaitGate(bar);
                      }
                    }
                  } catch {
                    // tickCache 还没就绪（刚加载/换谱）：保持上次位置
                  }
                },
                onFinished: () => {
                  setPlaying(false);
                  clearWaitGate();
                  // 连播队列:歌单「连播」进入后,播完自动切下一首
                  const next = useUi.getState().advancePlayQueue();
                  if (next) openScore(next);
                },
                onNoteMouseDown,
                onBeatMouseDown,
              }}
            />
            </div>
          )
        ) : (
          <div className="grid flex-1 place-items-center bg-paper-dim/40 px-6 text-center">
            {s?.status === "processing" ? (
              <div className="text-bind/60">
                <svg width="150" height="90" viewBox="0 0 150 90" fill="none" aria-hidden="true" className="mx-auto">
                  <g stroke="#ddd3b8" strokeWidth="1">
                    {Array.from({ length: 7 }, (_, i) => (
                      <line key={`v${i}`} x1={15 + i * 20} y1="8" x2={15 + i * 20} y2="82" />
                    ))}
                  </g>
                  <g stroke="#b9ad8a" strokeWidth="1.5">
                    {[25, 37, 49, 61, 73].map((y) => (
                      <line key={y} x1="15" y1={y} x2="135" y2={y} />
                    ))}
                  </g>
                  <rect x="46" y="25" width={`${Math.max(8, Math.min(58, ((runningJob?.progress ?? 0) / 100) * 58))}`} height="9" rx="2" fill="#2a5580" />
                </svg>
                <div className="mt-3 text-sm">
                  {t("正在识别，进度 {p}%", { p: runningJob?.progress ?? 0 })}
                </div>
                <div className="mt-1 max-w-md truncate select-text text-xs text-bind/55">
                  {runningJob?.message ?? "…"}
                </div>
                <button
                  onClick={async () => {
                    if (runningJob) {
                      await api.cancelRecognition(runningJob.id);
                    }
                  }}
                  className="mt-4 rounded-lg border border-hair-strong px-3 py-1.5 text-sm text-bind/80 hover:bg-paper-dim"
                >
                  {t("取消识别")}
                </button>
              </div>
            ) : (
              <div className="text-bind/60">
                <svg width="120" height="100" viewBox="0 0 120 100" fill="none" aria-hidden="true" className="mx-auto">
                  <rect x="30" y="10" width="60" height="80" rx="3" fill="#fffdf4" stroke="#b9ad8a" strokeWidth="1.5" />
                  <g stroke="#ddd3b8" strokeWidth="1.5">
                    {[35, 45, 55, 65, 75].map((y) => (
                      <line key={y} x1="40" y1={y} x2="80" y2={y} />
                    ))}
                  </g>
                  <path d="M42 30 h20 M42 42 h26 M42 54 h14" stroke="#c1b58e" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <div className="mx-auto mt-3 max-w-md select-text text-sm">
                  {s?.status === "failed"
                    ? t("识别失败：{e}", { e: s.errorMessage ?? t("未知错误") })
                    : t("这份谱还没有识别，点击上方「开始识别」")}
                </div>
                {canRecognize && (
                  <button
                    onClick={() => recognize.mutate()}
                    className="mt-4 rounded-lg bg-ink px-4 py-2 text-sm font-semibold text-paper hover:bg-ink-bright"
                  >
                    {t("开始识别")}
                  </button>
                )}
                {originalUrl && s?.sourceType !== "pdf" && (
                  <img src={originalUrl} alt="原图" className="mt-4 max-h-64 rounded-lg shadow" />
                )}
              </div>
            )}
          </div>
        )}

        {/* 视图控制簇（缩放 + 滚动方向），悬浮于查看器右上角 */}
        {isPlayable && asset.data && (
          <div
            className="absolute right-5 top-3 z-10 flex items-center gap-0.5 rounded-lg border border-hair bg-paper-bright/95 px-1 py-0.5 shadow-sm"
            role="group"
            aria-label="视图控制"
          >
            <button
              onClick={() => {
                if (!atApi) return;
                atApi.settings.display.scale = Math.max(0.5, atApi.settings.display.scale - 0.2);
                atApi.updateSettings();
                atApi.render();
                setScale(atApi.settings.display.scale);
                schedulePractice({ scale: atApi.settings.display.scale });
              }}
              disabled={scaleValue <= 0.51}
              aria-label={t("缩小")}
              className="px-2 py-1 text-sm text-bind/70 hover:text-ink disabled:opacity-40"
            >
              −
            </button>
            <span className="w-10 text-center text-micro text-bind/55">
              {Math.round(scaleValue * 100)}%
            </span>
            <button
              onClick={() => {
                if (!atApi) return;
                atApi.settings.display.scale = Math.min(2.5, atApi.settings.display.scale + 0.2);
                atApi.updateSettings();
                atApi.render();
                setScale(atApi.settings.display.scale);
                schedulePractice({ scale: atApi.settings.display.scale });
              }}
              disabled={scaleValue >= 2.49}
              aria-label={t("放大")}
              className="px-2 py-1 text-sm text-bind/70 hover:text-ink disabled:opacity-40"
            >
              ＋
            </button>
            <span className="mx-1 h-4 w-px bg-hair" />
            <button
              onClick={() => {
                if (!atApi) return;
                const next = layout === "page" ? LayoutMode.Horizontal : LayoutMode.Page;
                atApi.settings.display.layoutMode = next;
                atApi.updateSettings();
                atApi.render();
                setLayout(next === LayoutMode.Horizontal ? "horizontal" : "page");
                schedulePractice({ layout: next === LayoutMode.Horizontal ? "horizontal" : "page" });
              }}
              aria-label={t("切换滚动方向")}
              title={t("切换滚动方向")}
              className="flex items-center gap-1 px-2 py-1 text-xs text-bind/70 hover:text-ink"
            >
              {layout === "page" ? (
                <>
                  <IconLayoutHorizontal size={12} /> {t("横向")}
                </>
              ) : (
                <>
                  <IconLayoutPage size={12} /> {t("分页")}
                </>
              )}
            </button>
            <span className="mx-1 h-4 w-px bg-hair" />
            {/* 播放跟随方式：只影响播放时的自动滚动，不改谱面本身 */}
            <select
              value={follow}
              onChange={(e) => changeFollow(e.target.value as FollowMode)}
              aria-label="播放跟随方式"
              title="播放时谱面的跟随方式"
              className="cursor-pointer rounded bg-transparent py-1 pl-1 pr-0.5 text-xs text-bind/70 outline-none hover:text-ink"
            >
              <option value="line">逐行跟随</option>
              <option value="onDemand">按需翻页</option>
            </select>
          </div>
        )}

        {/* 音符修正浮层:顶部居中,操作收拢在一行 */}
        {noteEditOn && (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center px-3">
            <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-1.5 rounded-xl border border-hair bg-paper-bright/95 px-3 py-2 shadow-lg">
              {noteTarget ? (
                <>
                  <span className="whitespace-nowrap text-xs font-semibold text-bind">
                    {t("小节 {n}", { n: String(noteTarget.measure.measureIndex + 1) })}
                    {noteTarget.note
                      ? ` · ${pitchName(
                          readPitch(noteTarget.beat.noteEls[noteTarget.noteIndex]) ?? {
                            step: "?", alter: 0, octave: 0,
                          },
                        )}`
                      : ` · ${t("休止符")}`}
                  </span>
                  <span className="h-4 w-px bg-hair-strong" aria-hidden="true" />
                  {noteTarget.note ? (
                    <>
                      <OpBtn onClick={() => shiftPitch(-1, 0)} label="−½" title={t("降半音")} />
                      <OpBtn onClick={() => shiftPitch(1, 0)} label="+½" title={t("升半音")} />
                      <OpBtn onClick={() => shiftPitch(0, -1)} label="−8ve" title={t("降八度")} />
                      <OpBtn onClick={() => shiftPitch(0, 1)} label="+8ve" title={t("升八度")} />
                      <span className="h-4 w-px bg-hair-strong" aria-hidden="true" />
                      {durationChoices.map(({ d, label }) => (
                        <OpBtn
                          key={label}
                          onClick={() => setDuration(d)}
                          label={label}
                          title={t("改时值（再点同档位切附点）")}
                          active={noteTarget.beat.modelBeat?.duration === d}
                        />
                      ))}
                      <span className="h-4 w-px bg-hair-strong" aria-hidden="true" />
                      <OpBtn onClick={toggleRest} label={t("转休止")} title={t("音符转休止符")} />
                      <OpBtn onClick={deleteNote} label={t("删除")} title={t("删除音符")} danger />
                    </>
                  ) : (
                    <OpBtn
                      onClick={toggleRest}
                      label={t("转音符")}
                      title={t("休止符转音符(默认取前一个音的音高)")}
                    />
                  )}
                </>
              ) : (
                <span className="whitespace-nowrap text-xs text-bind/60">
                  {t("点击谱面音符开始修正 · 保存后播放才会反映修改")}
                </span>
              )}
              <span className="h-4 w-px bg-hair-strong" aria-hidden="true" />
              <button
                onClick={() => undoNoteEditRef.current()}
                disabled={noteJournalCount === 0}
                title={t("撤销 (Ctrl+Z)")}
                className="whitespace-nowrap rounded-md border border-hair-strong px-2 py-0.5 text-[11px] text-bind/70 hover:bg-paper-dim disabled:opacity-40"
              >
                {t("撤销")}
                {noteJournalCount > 0 ? ` (${noteJournalCount})` : ""}
              </button>
              <button
                onClick={tryExitNoteEdit}
                className="whitespace-nowrap rounded-md border border-hair-strong px-2 py-0.5 text-[11px] text-bind/70 hover:bg-paper-dim"
              >
                {t("退出修正")}
              </button>
              <button
                onClick={() => saveNoteEdits()}
                disabled={savingNoteEdits}
                className="whitespace-nowrap rounded-md bg-ink px-2.5 py-0.5 text-[11px] font-semibold text-paper hover:bg-ink-bright disabled:opacity-50"
              >
                {savingNoteEdits ? t("保存中…") : t("保存修正")}
                {noteJournalCount > 0 && !savingNoteEdits ? " •" : ""}
              </button>
            </div>
          </div>
        )}

        {/* AI 复核面板：右侧浮层，列出差异并逐条应用到 score-edit 通道 */}
        {reviewOpen && (
          <div className="pointer-events-none absolute inset-y-0 right-2 top-2 z-30 flex w-80 max-w-[45%]">
            <div className="pointer-events-auto flex max-h-[calc(100%-16px)] w-full flex-col self-start overflow-hidden rounded-xl border border-hair bg-paper-bright/95 shadow-lg">
              <div className="flex items-center gap-2 border-b border-hair px-3 py-2">
                <span className="text-xs font-semibold text-bind">{t("AI 复核")}</span>
                {reviewProgress && reviewProgress.total > 0 && (
                  <span className="text-[11px] text-bind/60">
                    {reviewProgress.done}/{reviewProgress.total}
                  </span>
                )}
                <span className="flex-1" />
                {!reviewRunning && (
                  <button
                    onClick={runReview}
                    className="rounded-md border border-hair-strong px-2 py-0.5 text-[11px] text-bind/70 hover:bg-paper-dim"
                  >
                    {reviewOutcome ? t("重新复核") : t("开始复核")}
                  </button>
                )}
                <button
                  onClick={tryCloseReview}
                  aria-label={t("关闭")}
                  className="rounded-md px-1 py-0.5 text-bind/60 hover:bg-paper-dim"
                >
                  <IconClose size={12} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
                {reviewRunning && (
                  <div className="py-3 text-xs text-bind/60">
                    <div className="mb-1.5 h-1 overflow-hidden rounded-full bg-paper-dim">
                      <div
                        className="h-full bg-ink/70 transition-all"
                        style={{
                          width: `${
                            reviewProgress && reviewProgress.total > 0
                              ? (reviewProgress.done / reviewProgress.total) * 100
                              : 4
                          }%`,
                        }}
                      />
                    </div>
                    {reviewProgress?.message ?? t("复核中…")}
                  </div>
                )}

                {reviewOutcome && !reviewRunning && (
                  <>
                    <div className="mb-2 text-[11px] text-bind/60">
                      {reviewOutcome.diffs.length > 0
                        ? t("共 {n} 处差异（覆盖 {b} 个小节，{c} 个图块）", {
                            n: String(reviewOutcome.diffs.length),
                            b: String(reviewOutcome.barsWithDiffs),
                            c: String(reviewOutcome.chunks),
                          })
                        : t("未发现差异（覆盖 {b} 个小节，{c} 个图块）", {
                            b: String(reviewOutcome.bars),
                            c: String(reviewOutcome.chunks),
                          })}
                    </div>
                    {reviewOutcome.diffs.length > 0 && (
                      <button
                        onClick={applyAllDiffs}
                        className="mb-2 w-full rounded-md bg-ink px-2 py-1 text-[11px] font-semibold text-paper hover:bg-ink-bright"
                      >
                        {t("全部应用")}
                      </button>
                    )}
                    <ul className="space-y-1.5">
                      {reviewOutcome.diffs.map((d, i) => {
                        const state = reviewApplied[i];
                        const applied = state === "ok";
                        const failed = !!state && state !== "ok";
                        return (
                          <li
                            key={i}
                            className={`rounded-lg border px-2 py-1.5 text-[11px] ${
                              applied
                                ? "border-ink/30 bg-ink/5"
                                : failed
                                  ? "border-spot-fail/40 bg-spot-fail/5"
                                  : "border-hair bg-paper-dim/40"
                            }`}
                          >
                            <div className="flex items-baseline gap-1.5">
                              <span className="shrink-0 font-semibold text-bind">
                                {t("小节 {n}", { n: String(d.bar) })}
                                {d.staff ? ` · ${t("谱表")} ${d.staff}` : ""}
                                {d.beat ? ` · #${d.beat}` : ""}
                              </span>
                              <span className="rounded bg-paper-dim px-1 text-[10px] text-bind/60">
                                {t(REVIEW_KIND_LABEL[d.kind] ?? d.kind)}
                              </span>
                              <span className="flex-1" />
                              {!applied && !failed && (
                                <button
                                  onClick={() => applyDiff(i, d)}
                                  className="shrink-0 rounded border border-hair-strong px-1.5 text-bind/70 hover:bg-paper-dim"
                                >
                                  {t("应用")}
                                </button>
                              )}
                              {applied && <span className="shrink-0 text-ink/60">{t("已应用")}</span>}
                            </div>
                            <div className="mt-0.5 text-bind/75">{d.detail}</div>
                            {(d.from || d.expected) && (
                              <div className="mt-0.5 font-mono text-[10px] text-bind/55">
                                {d.from ?? "?"} → {d.expected ?? "?"}
                              </div>
                            )}
                            {failed && <div className="mt-0.5 text-spot-fail/80">{state}</div>}
                          </li>
                        );
                      })}
                    </ul>
                    {reviewOutcome.warnings.length > 0 && (
                      <details className="mt-2 text-[10px] text-bind/50">
                        <summary className="cursor-pointer">
                          {t("{n} 条提示", { n: String(reviewOutcome.warnings.length) })}
                        </summary>
                        <ul className="mt-1 list-inside list-disc space-y-0.5">
                          {reviewOutcome.warnings.map((w, i) => (
                            <li key={i}>{w}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </>
                )}

                {!reviewRunning && !reviewOutcome && (
                  <div className="py-3 text-xs leading-relaxed text-bind/60">
                    {t("让 AI 对照原始扫描图逐小节复核识别结果，产出差异建议，确认后逐条应用到谱面。需要先配置 VLM 接口（与 AI 六线谱识别共用设置）。")}
                  </div>
                )}
              </div>

              {reviewJournalCount > 0 && (
                <div className="flex items-center gap-1.5 border-t border-hair px-3 py-2">
                  <span className="text-[11px] text-bind/60">
                    {t("已应用 {n} 处", { n: String(reviewJournalCount) })}
                  </span>
                  <span className="flex-1" />
                  <button
                    onClick={saveReview}
                    disabled={savingReview}
                    className="rounded-md bg-ink px-2.5 py-1 text-[11px] font-semibold text-paper hover:bg-ink-bright disabled:opacity-50"
                  >
                    {savingReview ? t("保存中…") : t("保存修改")}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 小节批注面板：点谱面打标记（难点/备注/目标），支持只练标记段 */}
        {marksOpen && (
          <div className="pointer-events-none absolute inset-y-0 right-2 top-2 z-30 flex w-72 max-w-[42%]">
            <div className="pointer-events-auto flex max-h-[calc(100%-16px)] w-full flex-col self-start overflow-hidden rounded-xl border border-hair bg-paper-bright/95 shadow-lg">
              <div className="flex items-center gap-2 border-b border-hair px-3 py-2">
                <span className="text-xs font-semibold text-bind">{t("批注")}</span>
                {(marks.data?.length ?? 0) > 0 && (
                  <span className="text-[11px] text-bind/60">
                    {t("{n} 条", { n: String(marks.data!.length) })}
                  </span>
                )}
                <span className="flex-1" />
                <button
                  onClick={practiceMarkedBars}
                  className="rounded-md border border-hair-strong px-2 py-0.5 text-[11px] text-bind/70 hover:bg-paper-dim"
                >
                  {t("只练标记段")}
                </button>
                <button
                  onClick={() => {
                    setMarksOpen(false);
                    setMarkEdit(null);
                  }}
                  aria-label={t("关闭")}
                  className="rounded-md px-1 py-0.5 text-bind/60 hover:bg-paper-dim"
                >
                  <IconClose size={12} />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
                {markEdit && (
                  <div className="mb-2 rounded-lg border border-ink/25 bg-ink/5 p-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-bind">
                        {t("小节 {n}", { n: String(markEdit.bar + 1) })}
                      </span>
                      <select
                        value={markEdit.kind}
                        onChange={(e) =>
                          setMarkEdit({ ...markEdit, kind: e.target.value as BarMark["kind"] })
                        }
                        aria-label={t("标记类型")}
                        className="rounded-md border border-hair-strong bg-paper-bright px-1.5 py-0.5 text-xs text-bind outline-none focus:border-ink"
                      >
                        <option value="hard">{t("难点")}</option>
                        <option value="note">{t("备注")}</option>
                        <option value="target">{t("目标")}</option>
                      </select>
                    </div>
                    <input
                      value={markEdit.text}
                      onChange={(e) => setMarkEdit({ ...markEdit, text: e.target.value })}
                      placeholder={t("写点什么（如「左手难点」「这里换弦」）")}
                      aria-label={t("批注内容")}
                      className="mt-1.5 w-full rounded-md border border-hair-strong bg-paper-bright px-2 py-1 text-xs text-bind outline-none focus:border-ink"
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveMark();
                      }}
                    />
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <button
                        onClick={() => void saveMark()}
                        className="rounded-md bg-ink px-2.5 py-1 text-[11px] font-semibold text-paper hover:bg-ink-bright"
                      >
                        {t("保存")}
                      </button>
                      {markEdit.id && (
                        <button
                          onClick={() => void removeMark(markEdit.id!)}
                          className="rounded-md border border-hair-strong px-2.5 py-1 text-[11px] text-spot-fail/80 hover:bg-paper-dim"
                        >
                          {t("删除标记")}
                        </button>
                      )}
                      <span className="flex-1" />
                      <button
                        onClick={() => setMarkEdit(null)}
                        className="rounded-md px-2 py-1 text-[11px] text-bind/60 hover:bg-paper-dim"
                      >
                        {t("取消")}
                      </button>
                    </div>
                  </div>
                )}

                {!markEdit && (
                  <div className="mb-2 text-[11px] leading-4 text-bind/55">
                    {t("点谱面任意小节打标记；标过的小节左上角有金标")}
                  </div>
                )}

                {(marks.data?.length ?? 0) === 0 && !markEdit ? (
                  <div className="py-2 text-xs text-bind/50">{t("还没有标记")}</div>
                ) : (
                  <ul className="space-y-1">
                    {(marks.data ?? []).map((m) => (
                      <li
                        key={m.id}
                        className="group flex items-baseline gap-1.5 rounded-lg border border-hair bg-paper-dim/40 px-2 py-1.5 text-[11px]"
                      >
                        <button
                          onClick={() => seekToBar(m.barIndex)}
                          title={t("跳到该小节")}
                          className="shrink-0 font-semibold text-bind hover:text-ink hover:underline"
                        >
                          {t("小节 {n}", { n: String(m.barIndex + 1) })}
                        </button>
                        <span
                          className={`shrink-0 rounded px-1 text-[10px] ${
                            m.kind === "hard"
                              ? "bg-gold/20 text-ink"
                              : m.kind === "target"
                                ? "bg-ink/10 text-ink"
                                : "bg-paper-dim text-bind/60"
                          }`}
                        >
                          {m.kind === "hard" ? t("难点") : m.kind === "target" ? t("目标") : t("备注")}
                        </span>
                        <span
                          className="min-w-0 flex-1 cursor-pointer truncate text-bind/75"
                          title={m.text}
                          onClick={() =>
                            setMarkEdit({ bar: m.barIndex, kind: m.kind, text: m.text, id: m.id })
                          }
                        >
                          {m.text || "—"}
                        </span>
                        <button
                          onClick={() => void removeMark(m.id)}
                          aria-label={t("删除标记")}
                          className="shrink-0 text-bind/40 opacity-0 transition group-hover:opacity-100 hover:text-spot-fail"
                        >
                          <IconClose size={11} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 原图对照层：播放位置同步高亮当前小节；版面分析失败时兜底为静态图/PDF */}
        {showOriginal && originalUrl && (
          <OriginalSyncPanel
            scoreId={scoreId}
            barCount={scoreModelRef.current?.masterBars.length ?? 0}
            staves={scoreModelRef.current?.tracks[0]?.staves.length ?? 0}
            currentBar={currentBar}
            invertScan={invertScan}
            onToggleInvert={() => setInvertScanOverride(!invertScan)}
            fallback={
              originalAssetPath?.toLowerCase().endsWith(".pdf") ? (
                // 固定 208px：始终小于对照区最大高（min 窗约 212px），消除 iframe 嵌套双滚条
                <iframe
                  src={originalUrl}
                  className={`h-52 w-full rounded border border-hair bg-paper-bright ${invertScan ? "scan-invert" : ""}`}
                  title="原图"
                />
              ) : (
                <img
                  src={originalUrl}
                  alt="原图"
                  className={`mx-auto max-w-full ${invertScan ? "scan-invert" : ""}`}
                />
              )
            }
          />
        )}
      </div>

      {isPlayable && asset.data && practice.isSuccess && (
        <PlayerBar
          api={atApi}
          scoreId={scoreId}
          playing={playing}
          currentTimeMs={position.currentTimeMs}
          endTimeMs={position.endTimeMs}
          currentTick={position.currentTick}
          tracks={tracks}
          initialSpeed={practice.data?.speed}
          initialVolume={practice.data?.volume}
          initialLoop={practice.data?.loopEnabled}
          initialMetronome={practice.data?.metronomeEnabled}
          initialMetronomeVolume={practice.data?.metronomeVolume}
          initialCountIn={practice.data?.countInEnabled}
          initialAB={
            practice.data?.abStart != null && practice.data?.abEnd != null
              ? { startTick: practice.data.abStart, endTick: practice.data.abEnd }
              : null
          }
          onPractice={schedulePractice}
          baseTempo={scoreModelRef.current?.tempo}
          followOn={followOn}
          followStatus={followStatus}
          followScope={followScope}
          followStrict={followStrict}
          midiDevice={midiDevice}
          staffCount={staffCount}
          onToggleFollow={() => void toggleFollow()}
          waitOn={waitOn}
          waitPhase={waitPhase}
          waitBar={waitGateRef.current.armed ? waitGateRef.current.bar + 1 : null}
          waitProgress={waitProgress}
          onToggleWait={() => void toggleWait()}
          onWaitAction={onWaitAction}
          abRequest={abRequest}
          onFollowScopeChange={changeFollowScope}
          onFollowStrictChange={changeFollowStrict}
          onMidiDeviceChange={(d) => void changeMidiDevice(d)}
          initialTargetBpm={practice.data?.targetBpm}
          initialLadderOn={practice.data?.ladderEnabled}
          initialLadderStep={practice.data?.ladderStep}
          onActiveSegmentChange={onActiveSegmentChange}
          onTransposeChange={(v) => {
            transposeRef.current = v;
          }}
          onToggleMute={(track) => {
            if (!atApi) return;
            const current = tracks.find((t) => t.track.index === track.index);
            const muted = !current?.muted;
            atApi.changeTrackMute([track], muted);
            setTracks((ts) =>
              ts.map((t) => (t.track.index === track.index ? { ...t, muted } : t)),
            );
          }}
        />
      )}
      {showAtxEditor && (
        <div className="anim-fade-in fixed inset-0 z-30 grid place-items-center bg-black/40">
          <div
            ref={atxDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="校对编辑器"
            className="anim-pop-in flex h-[88%] w-[1100px] max-w-[96%] flex-col rounded-xl border border-hair bg-paper-bright p-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <div className="font-disp text-base font-bold text-bind">
                {t("校对编辑器 — 原图对照 · alphaTex")}
              </div>
              <div className="flex items-center gap-3">
                <label className="flex cursor-pointer items-center gap-1 text-xs text-bind/60">
                  <input
                    type="checkbox"
                    checked={atxSync}
                    onChange={(e) => setAtxSync(e.target.checked)}
                    className="h-3.5 w-3.5 accent-ink"
                  />
                  {t("滚动同步")}
                </label>
                <button
                  onClick={closeAtxEditor}
                  aria-label={t("关闭校对编辑器")}
                  className="text-bind/40 transition hover:text-bind"
                >
                  <IconClose size={13} />
                </button>
              </div>
            </div>

            <div className="mt-2 flex min-h-0 flex-1 gap-3">
              {/* 左：原图对照 */}
              <div className="flex w-1/2 min-w-0 flex-col rounded-lg border border-hair bg-paper-dim/50">
                <div className="flex items-center justify-between border-b border-hair px-2 py-1.5 text-xs text-bind/60">
                  <span title={t("点击谱面自动定位小节")}>
                    {t("原始扫描图")}
                    {atxAnalyzing ? t(" · 分析中…") : t(" · 点击可定位小节")}
                  </span>
                  <span className="flex items-center gap-2">
                    {editorPages.length > 1 && (
                      <span className="flex items-center gap-1">
                        <button
                          onClick={() => setAtxPageIndex((p) => Math.max(0, p - 1))}
                          disabled={atxPageIndex === 0}
                          aria-label="上一页"
                          className="rounded border border-hair-strong px-1.5 py-0.5 disabled:opacity-40"
                        >
                          <IconCaretLeft size={11} />
                        </button>
                        第 {atxPageIndex + 1} / {editorPages.length} 页
                        <button
                          onClick={() => setAtxPageIndex((p) => Math.min(editorPages.length - 1, p + 1))}
                          disabled={atxPageIndex >= editorPages.length - 1}
                          aria-label="下一页"
                          className="rounded border border-hair-strong px-1.5 py-0.5 disabled:opacity-40"
                        >
                          <IconCaretRight size={11} />
                        </button>
                      </span>
                    )}
                    <button
                      onClick={() => setInvertScanOverride(!invertScan)}
                      aria-pressed={invertScan}
                      title="反色显示扫描件（夜读时黑纸白墨）"
                      className={`rounded border px-1.5 py-0.5 ${
                        invertScan
                          ? "border-ink/60 bg-ink/10 font-semibold text-ink"
                          : "border-hair-strong text-bind/60 hover:bg-paper-dim"
                      }`}
                    >
                      反色
                    </button>
                  </span>
                </div>
                <div ref={atxImgRef} className="min-h-0 flex-1 overflow-auto p-2">
                  {atxImageUrl ? (
                    <img
                      src={atxImageUrl}
                      alt="原图"
                      className={`mx-auto w-full cursor-crosshair ${invertScan ? "scan-invert" : ""}`}
                      title="点击谱面定位小节"
                      onClick={(e) => estimateBarFromClick(e)}
                    />
                  ) : (
                    <div className="grid h-full place-items-center text-xs text-bind/55">
                      {t("无原图")}
                    </div>
                  )}
                </div>
              </div>

              {/* 右：alphaTex 编辑区 */}
              <div className="flex w-1/2 min-w-0 flex-col rounded-lg border border-hair">
                <div className="flex items-center justify-between border-b border-hair px-2 py-1.5 text-xs text-bind/60">
                  <span>
                    {t("alphaTex · 共 {n} 小节", { n: atxBarCount })}
                    {atxCaretBar > 0 && (
                      <span className="ml-2 font-semibold text-ink">
                        {t("光标在第 {n} 小节", { n: atxCaretBar })}
                      </span>
                    )}
                  </span>
                  <span className="flex items-center gap-1">
                    <input
                      value={atxJumpTo}
                      onChange={(e) => setAtxJumpTo(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") goToBar(Number(atxJumpTo));
                      }}
                      placeholder={t("小节")}
                      aria-label={t("跳转到小节")}
                      className="w-14 rounded border border-hair-strong bg-paper-bright px-1.5 py-0.5 text-right text-bind"
                    />
                    <button
                      onClick={() => goToBar(Number(atxJumpTo))}
                      className="rounded border border-hair-strong px-1.5 py-0.5 hover:bg-paper-dim"
                    >
                      {t("跳转")}
                    </button>
                  </span>
                </div>
                <div className="rounded-lg bg-spot-wait/10 px-3 py-1.5 text-micro text-spot-wait">
                  品.弦（5.4 = 4弦5品）· :4/:8/:16 时值 · r 休止 · x.弦 闷音 · {"{h}"}{"{p}"}{"{s}"} 击勾滑 · | 分小节
                </div>
                <textarea
                  ref={atxTextRef}
                  value={atxDraft}
                  onChange={(e) => setAtxDraft(e.target.value)}
                  onSelect={(e) => {
                    const pos = (e.target as HTMLTextAreaElement).selectionStart;
                    setAtxCaretBar(atxDraft.slice(0, pos).split("|").length);
                  }}
                  onScroll={(e) => syncScroll("text", e.currentTarget)}
                  spellCheck={false}
                  autoFocus
                  aria-label="alphaTex 谱文"
                  className="min-h-0 flex-1 resize-none rounded-b-lg p-3 font-mono text-xs leading-4 text-bind outline-none"
                />
              </div>
            </div>

            {atxMsg && <div className="mt-1 text-xs text-spot-ok">{atxMsg}</div>}
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-xs text-spot-wait">
                {atxDirty ? t("有未保存的修改") : ""}
              </span>
              <div className="flex justify-end gap-2">
                <button
                  onClick={closeAtxEditor}
                  className="rounded-lg border border-hair-strong px-4 py-1.5 text-sm text-bind/80 hover:bg-paper-dim"
                >
                  {t("取消")}
                </button>
              <button
                onClick={async () => {
                  try {
                    await api.saveAlphaTex(scoreId, atxDraft);
                    setAtxMsg("已保存");
                    setShowAtxEditor(false);
                    setLoadKey((k) => k + 1);
                    queryClient.invalidateQueries({ queryKey: ["asset"] });
                  } catch (e) {
                    setAtxMsg(`保存失败：${String(e)}`);
                  }
                }}
                className="rounded-lg bg-ink px-4 py-1.5 text-sm font-semibold text-paper hover:bg-ink-bright"
              >
                {t("保存并刷新")}
              </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {showLog && (
        <div className="anim-fade-in fixed inset-0 z-30 grid place-items-center bg-black/40" onClick={() => setShowLog(false)}>
          <div
            ref={logDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="识别引擎日志"
            className="anim-pop-in flex h-[80%] w-[720px] max-w-[90%] flex-col rounded-xl border border-hair bg-paper-bright p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="font-disp text-base font-bold text-bind">{t("识别引擎日志")}</div>
              <button
                onClick={() => setShowLog(false)}
                aria-label={t("关闭日志")}
                className="text-bind/40 transition hover:text-bind"
              >
                <IconClose size={13} />
              </button>
            </div>
            {/* 引擎在说话:应用内唯一的大面积深色块,油墨绿的终端 */}
            <pre className="mt-3 flex-1 overflow-auto whitespace-pre-wrap rounded-lg bg-ink-deep p-3 text-micro text-cream/90">
              {logText}
            </pre>
          </div>
        </div>
      )}

      {/* 删除确认（window.confirm 在 wry 中不可用） */}
      <ConfirmDialog
        open={confirmingDelete}
        title={t("删除曲谱")}
        message={t("将永久删除「{t}」及其全部文件。删除后 30 秒内可在曲库撤销。", {
          t: s?.title ?? "",
        })}
        confirmLabel={t("删除")}
        onConfirm={() => {
          setConfirmingDelete(false);
          if (!s) return;
          softDeleteScores([s.id], `「${s.title}」`, queryClient);
          openLibrary();
        }}
        onCancel={() => setConfirmingDelete(false)}
      />

      {/* 重新识别守卫：覆盖已校对/手改谱文前先确认 */}
      <ConfirmDialog
        open={confirmingRerecognize}
        title={t("重新识别")}
        message={
          s?.musicxmlPath?.endsWith(".atx")
            ? t("当前谱文包含已保存的校对内容，重新识别将用新的识别结果覆盖它。原扫描图保留。")
            : t("该曲谱包含手动修正过的音符，重新识别将覆盖修正结果。原扫描图保留。")
        }
        confirmLabel={t("覆盖并重识")}
        onConfirm={() => {
          setConfirmingRerecognize(false);
          recognize.mutate();
        }}
        onCancel={() => setConfirmingRerecognize(false)}
      />

      {/* AI 复核脏退出守卫 */}
      <ConfirmDialog
        open={confirmDiscardReview}
        title={t("放弃未保存的复核修改？")}
        message={t("已应用的复核修改尚未保存，关闭后将丢失。")}
        confirmLabel={t("放弃修改")}
        onConfirm={discardReview}
        onCancel={() => setConfirmDiscardReview(false)}
      />

      {/* 音符修正脏退出守卫 */}
      <ConfirmDialog
        open={confirmDiscardNoteEdits}
        title={t("放弃未保存的修正？")}
        message={t("音符修正尚未保存，退出后将丢失。")}
        confirmLabel={t("放弃修改")}
        onConfirm={() => {
          setConfirmDiscardNoteEdits(false);
          closeNoteEdit();
        }}
        onCancel={() => setConfirmDiscardNoteEdits(false)}
      />

      {/* 编辑器脏草稿守卫 */}
      <ConfirmDialog
        open={confirmDiscardAtx}
        title={t("放弃未保存的修改？")}
        message={t("校对编辑器的修改尚未保存，关闭后将丢失。")}
        confirmLabel={t("放弃修改")}
        onConfirm={() => {
          setConfirmDiscardAtx(false);
          setShowAtxEditor(false);
        }}
        onCancel={() => setConfirmDiscardAtx(false)}
      />
    </div>
  );
}

/// 「⋯」溢出菜单：收纳低频/危险操作，保持头部三锚点（识别 / 原图 / 导出）
function OverflowMenu({
  items,
}: {
  items: { label: string; danger?: boolean; onClick: () => void }[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useDismissOnEsc(open, () => setOpen(false));
  return (
    <div className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label={t("更多操作")}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`grid h-8 w-8 place-items-center rounded-lg border ${
          open
            ? "border-ink/50 bg-ink/10 text-ink"
            : "border-hair-strong text-bind/80 hover:bg-paper-dim"
        }`}
      >
        <IconOverflow size={15} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            role="menu"
            aria-label={t("更多操作")}
            className="anim-pop-in absolute right-0 top-full z-20 mt-1 w-44 rounded-lg border border-hair bg-paper-bright py-1 shadow-lg"
          >
            {items.map((it) => (
              <button
                key={it.label}
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  it.onClick();
                }}
                className={`block w-full truncate px-3 py-1.5 text-left text-sm hover:bg-paper-dim ${
                  it.danger ? "text-spot-fail" : "text-bind/85"
                }`}
              >
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/// 「原图」分体按钮：主键一键开/关对照层，右侧小三角展开菜单（新窗口打开等）
function OriginalMenu({
  active,
  onToggle,
  onOpenWindow,
  onOpenExternal,
}: {
  active: boolean;
  onToggle: () => void;
  onOpenWindow: () => void;
  onOpenExternal: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useDismissOnEsc(open, () => setOpen(false));
  const tone = active
    ? "border-ink/50 bg-ink/10 font-semibold text-ink"
    : "border-hair-strong text-bind/80 hover:bg-paper-dim";
  return (
    <div className="relative flex shrink-0">
      <button
        onClick={onToggle}
        title={active ? t("隐藏原图对照") : t("对照原图")}
        className={`whitespace-nowrap rounded-l-lg border border-r-0 px-2.5 py-1.5 text-sm ${tone}`}
      >
        {t("原图")}
      </button>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label={t("原图选项")}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`grid w-6 place-items-center rounded-r-lg border ${tone}`}
      >
        <IconCaretDown size={11} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            role="menu"
            aria-label={t("原图选项")}
            className="anim-pop-in absolute right-0 top-full z-20 mt-1 w-48 rounded-lg border border-hair bg-paper-bright py-1 shadow-lg"
          >
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onToggle();
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim"
            >
              {active ? t("收起对照") : t("对照原图")}
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenWindow();
              }}
              title={t("在独立窗口中打开原稿，可切换亮暗色")}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim"
            >
              {t("新窗口打开")}
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenExternal();
              }}
              title={t("用系统默认程序打开扫描件，可自由缩放、翻页、打印")}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim"
            >
              {t("使用默认程序打开")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/// 导出下拉菜单（收拢 MIDI / 乐谱源文件两个入口）
function ExportMenu({
  onMidi,
  onAudio,
  audioPct,
  audioEncoding,
  onSource,
  sourceLabel,
}: {
  onMidi: () => void;
  onAudio: (format: "wav" | "mp3") => void;
  audioPct: number | null;
  audioEncoding: boolean;
  onSource: () => void;
  sourceLabel: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useDismissOnEsc(open, () => setOpen(false));
  const audioBusy = audioPct !== null || audioEncoding;
  const audioLabel = (idle: string) =>
    audioPct === null ? idle : audioEncoding ? t("MP3 编码中") + ` ${audioPct}%` : t("渲染音频中") + ` ${audioPct}%`;
  return (
    <div className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`flex items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-sm ${
          open
            ? "border-ink/50 bg-ink/10 font-semibold text-ink"
            : "border-hair-strong text-bind/80 hover:bg-paper-dim"
        }`}
      >
        {t("导出")} <IconCaretDown size={11} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            role="menu"
            aria-label={t("导出")}
            className="anim-pop-in absolute right-0 top-full z-20 mt-1 w-44 rounded-lg border border-hair bg-paper-bright py-1 shadow-lg"
          >
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onMidi();
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim"
            >
              {t("导出 MIDI")}
            </button>
            <button
              role="menuitem"
              disabled={audioBusy}
              onClick={() => {
                setOpen(false);
                onAudio("wav");
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim disabled:opacity-50"
            >
              {audioLabel(t("导出音频 (WAV)"))}
            </button>
            <button
              role="menuitem"
              disabled={audioBusy}
              onClick={() => {
                setOpen(false);
                onAudio("mp3");
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim disabled:opacity-50"
            >
              {audioLabel(t("导出音频 (MP3)"))}
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onSource();
              }}
              className="block w-full px-3 py-1.5 text-left text-sm text-bind/85 hover:bg-paper-dim"
            >
              {sourceLabel}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/// 修正浮层里的小操作钮（音高步进/时值档位/转换）
function OpBtn({
  onClick,
  label,
  title,
  danger = false,
  active = false,
}: {
  onClick: () => void;
  label: string;
  title: string;
  danger?: boolean;
  active?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`shrink-0 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${
        active
          ? "border-ink/50 bg-ink/10 text-ink"
          : danger
            ? "border-hair text-bind/70 hover:border-spot-fail/40 hover:bg-spot-fail/10 hover:text-spot-fail"
            : "border-hair-strong text-bind/70 hover:bg-paper-dim hover:text-ink"
      }`}
    >
      {label}
    </button>
  );
}
