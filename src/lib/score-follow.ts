/// 跟随练习模式的对齐引擎：把弹下的音符对到谱面步序上，让光标"弹到哪跟到哪"。
///
/// 算法是**两段窗口贪心**（不是完整在线 DTW）：
/// 1. 相似度用 precision 主导的加权和（0.7p + 0.3r）——手分离练习（只弹谱面的一
///    部分，recall 低）分数仍高，而错音簇（p、r 双低）被拒之门外；
/// 2. 近窗 d ∈ [0,3)（原地或前进 2 步）用 threshold：正常演奏、错音后的重新锚定
///    都在这里发生；
/// 3. 远窗 d ∈ [3,window) 用 skipThreshold（更高）：只放行"真的跳到后面弹了整段
///    内容"，避免错音/重复弹奏误匹配到远处；
/// 4. 重复守卫：与上一次命中内容 ≥90% 相同的弹奏视为"弹重了"，不推进也不计
///    stray（配套 app 的核心场景：一小节反复练）。
///
/// 不匹配计 stray，连续 stray 达阈值判"漂移"，点谱面重锚定。速度完全无关——
/// 只比较音高多重集，不含时值。
///
/// 与 score-edit.ts 的教训一致：模型上 `staves[s].bars[i]` 与 `masterBars[i]`
/// 一一对齐，`Note.realValue` 是 sounding MIDI 音高，`beat.playbackStart` 是
/// 小节内 tick（绝对 tick = masterBar.start + playbackStart）。

import { model } from "@coderline/alphatab";

/// 跨谱表（双手同弹）的步合并窗口：tick 差 ≤ 60（1/32 音符 @480/四分）视为同时
const MERGE_TICK_WINDOW = 60;
/// 一次 feed 里同簇音符允许的最大时间差（ms；MIDI 事件到达时由调用方聚簇）
export const CLUSTER_WINDOW_MS = 30;
/// 近距窗口：原地（d0）+ 紧邻下一步（d1），常规阈值。
/// 远距恢复（d ∈ [2,12)）要求 score ≥ 0.95 且 precision = 1.0——只有"弹的是
/// 某一步的精确内容"才允许跳（连错两簇后靠精确内容重新对齐；错音簇几乎不可能
/// 伪造精确命中）。宽窗/低阈值的远距匹配探针实测必被琶音类曲谱诱跳（级联漂移），
/// 结构上禁止；真正的多步跳过走"漂移提示 → 点谱面重锚定"。
const NEAR_WINDOW = 2;
/// 远距恢复窗口（步）与门槛
const FAR_WINDOW = 12;
const FAR_SCORE = 0.95;
/// 连续 stray 多少次判定漂移
const DRIFT_AFTER_STRAYS = 4;
export interface FollowStep {
  /// 该步应弹的音高（多重集排序快照，MIDI 编号）
  pitches: number[];
  /// 所在小节（masterBar 下标）
  barIndex: number;
  /// 光标锚定的模型 beat
  beat: model.Beat;
  /// 绝对 tick（合并后取最早）
  tick: number;
}

export type FollowScope = "all" | number;

/// 从模型提取步序：所选谱表上每个带音符的 beat 一步，按 tick 排序后把
/// tick 接近的步合并（pitch 取并集）——钢琴双手同弹是一个"演奏簇"。
export function extractFollowSteps(
  score: model.Score,
  scope: FollowScope,
): FollowStep[] {
  const track = score.tracks[0];
  if (!track) return [];
  const staffIdxs = scope === "all" ? track.staves.map((_, i) => i) : [scope];

  const raw: FollowStep[] = [];
  for (const s of staffIdxs) {
    const staff = track.staves[s];
    if (!staff) continue;
    for (const bar of staff.bars) {
      for (const voice of bar.voices) {
        for (const beat of voice.beats) {
          if (beat.notes.length === 0) continue;
          const pitches = beat.notes.map((n) => n.realValue).sort((a, b) => a - b);
          raw.push({
            pitches,
            barIndex: bar.index,
            beat,
            tick: bar.masterBar.start + beat.playbackStart,
          });
        }
      }
    }
  }
  raw.sort((a, b) => a.tick - b.tick);

  const merged: FollowStep[] = [];
  for (const step of raw) {
    const last = merged[merged.length - 1];
    if (last && step.tick - last.tick <= MERGE_TICK_WINDOW) {
      const set = new Set([...last.pitches, ...step.pitches]);
      last.pitches = [...set].sort((a, b) => a - b);
      last.tick = Math.min(last.tick, step.tick);
    } else {
      merged.push({ ...step, pitches: [...step.pitches] });
    }
  }
  return merged;
}

export interface FeedResult {
  matched: boolean;
  /// 命中的步（matched 时非空）
  step: FollowStep | null;
  /// 本次推进跳过的步数（= 用户漏弹/跳过的内容）
  skipped: number;
  /// 光标原地不动（错音等待 / 谱面暂无匹配）
  held: boolean;
  /// 连续不匹配达到漂移阈值（UI 应提示点谱面重锚定）
  drifted: boolean;
  /// 当前位置（小节号，1 起；用于状态显示）
  bar: number | null;
}

export interface FollowStatus {
  state: "idle" | "aligned" | "drift" | "done";
  bar: number | null;
}

/// 多重集 precision/recall 的加权和：precision 主导（0.7/0.3）。
/// 手分离（只弹谱面一部分）precision=1、recall 低 → 分数仍高；
/// 错音簇 p/r 双低 → 分数低被拒。重复音用计数去重（同一音弹两次 ≠ 一个音）。
function multisetIntersect(played: number[], expected: number[]): number {
  const counts = new Map<number, number>();
  for (const p of expected) counts.set(p, (counts.get(p) ?? 0) + 1);
  let inter = 0;
  for (const p of played) {
    const c = counts.get(p) ?? 0;
    if (c > 0) {
      inter += 1;
      counts.set(p, c - 1);
    }
  }
  return inter;
}

function matchScore(played: number[], expected: number[]): number {
  if (played.length === 0 || expected.length === 0) return 0;
  const inter = multisetIntersect(played, expected);
  const precision = inter / played.length;
  const recall = inter / expected.length;
  return 0.7 * precision + 0.3 * recall;
}

/// 弹下的音里有多少比例是这一步谱面上真的有的（错音检测用）
function precisionOf(played: number[], expected: number[]): number {
  if (played.length === 0) return 0;
  return multisetIntersect(played, expected) / played.length;
}

interface Candidate {
  index: number;
  score: number;
}

export class FollowAligner {
  private steps: FollowStep[];
  private position = 0;
  private strays = 0;
  /// 累计被跳过的步数（练习弱项的原始信号，后续统计用）
  misses = 0;
  threshold = 0.55;
  /// 分支计数（探针/调参用）：每个判定分支各吃到多少 feed
  debugCounts = { stay: 0, d0: 0, near: 0, stray: 0 };

  constructor(
    steps: FollowStep[],
    threshold = 0.55,
  ) {
    this.steps = steps;
    this.threshold = threshold;
  }

  get atEnd(): boolean {
    return this.position >= this.steps.length;
  }

  resetToBar(barIndex: number): void {
    const idx = this.steps.findIndex((s) => s.barIndex >= barIndex);
    this.position = idx < 0 ? this.steps.length : idx;
    this.strays = 0;
    this.debugCounts = { stay: 0, d0: 0, near: 0, stray: 0 };
  }

  reset(): void {
    this.position = 0;
    this.strays = 0;
    this.misses = 0;
    this.debugCounts = { stay: 0, d0: 0, near: 0, stray: 0 };
  }

  /// 窗口搜索：加权和达阈值 **且** 弹的音基本都是该步谱面内容（precision ≥ 0.9）。
  /// precision 门是错音与漏弹的真正判别器——漏弹恢复时弹的是某一步的精确内容
  /// （p=1.0），而错音簇必然混入谱上没有的音（p < 0.9），无论它碰巧和哪个近邻步
  /// 相似都会被拒。探索报告见 AGENTS.md「跟随练习模式」。
  private search(from: number, to: number, th: number, played: number[]): Candidate | null {
    let best: Candidate | null = null;
    const end = Math.min(this.steps.length, to);
    for (let i = Math.max(this.position, from); i < end; i++) {
      const pitches = this.steps[i].pitches;
      const score = matchScore(played, pitches);
      if (score < th) continue;
      if (precisionOf(played, pitches) < 0.9) continue;
      if (!best || score > best.score) {
        best = { index: i, score };
      }
    }
    return best;
  }

  feed(pitches: number[]): FeedResult {
    const base = { skipped: 0, drifted: false, bar: this.currentBar() };
    if (this.atEnd) {
      return { matched: false, step: null, held: false, ...base, bar: null };
    }

    // 1) 当前步直接判定（d0）：分数达阈值且弹的音基本都是谱上的（precision 高）
    //    → 就是这一步，推进。连续相同内容的步也在这里正确推进
    //    （重复和弦/反复音型是谱面内容，不是"弹重了"）
    const current = this.steps[this.position];
    const d0 = matchScore(pitches, current.pitches);
    const d0Precision = precisionOf(pitches, current.pitches);
    if (d0 >= this.threshold && (d0Precision >= 0.9 || d0 >= 0.9)) {
      this.debugCounts.d0 += 1;
      this.strays = 0;
      this.position += 1;
      return { matched: true, step: current, skipped: 0, held: false, drifted: false, bar: current.barIndex + 1 };
    }

    // 2) 紧邻下一步（d1）：漏弹一步后的恢复；precision 门挡住错音误配
    let hit = this.search(this.position + 1, this.position + NEAR_WINDOW, this.threshold, pitches);

    // 4) 原地等待：d0 中等且混入了谱上没有的音（precision 低）→ 错音/犹豫，
    //    光标不动（d1 精确命中优先于此）
    if (!hit && d0 >= this.threshold * 0.7 && d0Precision < 0.9) {
      this.debugCounts.stay += 1;
      this.strays = 0;
      return { matched: false, step: null, held: true, ...base };
    }

    // 5) 远距精确恢复：连错/漏多簇后，弹的又是某一步的精确内容 → 跳过去重新对齐
    if (!hit) {
      const far = this.search(this.position + NEAR_WINDOW, this.position + FAR_WINDOW, FAR_SCORE, pitches);
      if (far && precisionOf(pitches, this.steps[far.index].pitches) >= 1) {
        hit = far;
      }
    }

    if (hit) {
      this.debugCounts.near += 1;
      const skipped = hit.index - this.position;
      this.misses += skipped;
      this.strays = 0;
      this.position = hit.index + 1;
      return {
        matched: true,
        step: this.steps[hit.index],
        skipped,
        held: false,
        drifted: false,
        bar: this.steps[hit.index].barIndex + 1,
      };
    }

    this.debugCounts.stray += 1;
    this.strays += 1;
    return {
      matched: false,
      step: null,
      held: false,
      skipped: 0,
      drifted: this.strays >= DRIFT_AFTER_STRAYS,
      bar: this.currentBar(),
    };
  }


  currentBar(): number | null {
    const step = this.steps[this.position];
    return this.atEnd || !step ? null : step.barIndex + 1;
  }

  /// 当前待匹配步（重锚定后立即显示光标用；无则 null）
  currentStep(): FollowStep | null {
    return this.atEnd ? null : (this.steps[this.position] ?? null);
  }

  status(): FollowStatus {
    if (this.atEnd) return { state: "done", bar: null };
    if (this.strays >= DRIFT_AFTER_STRAYS) return { state: "drift", bar: this.currentBar() };
    if (this.position === 0 && this.strays === 0) return { state: "idle", bar: this.currentBar() };
    return { state: "aligned", bar: this.currentBar() };
  }
}
