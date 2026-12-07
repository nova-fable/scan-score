/// AI 复核差异 → score-edit 编辑操作的映射。
///
/// 定位规则与 Rust 侧 review.rs 的「按小节摘要」语义一致：
/// - bar  = ctx.measures 的下标 + 1（归一化后单 part 文档，measureIndex 即小节号 - 1）
/// - staff = XML <staff> 编号（1 起）→ staffIndex - 1
/// - beat  = 该谱表内按 document 顺序数到的第 N 个 beat（<chord/> 并入前一个 beat，grace 也算）
/// - from  = 可选的音名（D5 / F#4），用于在和弦拍点里定位具体成员；缺省取 index 0
///
/// 应用前的最后一道保险仍是 EditContext 的小节校验：小节没走通 walk↔model 全等比对
/// 的差异直接标失败，不碰模型与 DOM——宁少勿错。

import { model, type AlphaTabApi, type Settings } from "@coderline/alphatab";
import {
  opDeleteNote,
  opSetDuration,
  opShiftPitch,
  opToggleRest,
  readPitch,
  type EditContext,
  type JournalEntry,
  type NoteTarget,
  type Pitch,
  type WalkBeat,
} from "./score-edit";
import type { ReviewDiff } from "./tauri";

const CHILD = (el: Element, name: string) =>
  Array.from(el.children).filter((c) => c.localName === name);

const STEP_CHROMATIC: Record<string, number> = {
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
};

/// "F#4" / "Eb3" / "B♭5" / "C4" → Pitch；解析不出返回 null
export function parsePitchName(raw: string | null | undefined): Pitch | null {
  if (!raw) return null;
  const m = raw.trim().match(/^([A-Ga-g])([#♯bx𝄪]*|♭+)(-?\d+)$/);
  if (!m) return null;
  const step = m[1].toUpperCase();
  const acc = m[2]
    .replace(/♯|x|𝄪/g, "#")
    .replace(/♭/g, "b");
  const alter = (acc.match(/#/g) ?? []).length - (acc.match(/b/g) ?? []).length;
  return { step, alter, octave: Number(m[3]) };
}

const samePitch = (a: Pitch | null, b: Pitch | null) =>
  !!a && !!b && a.step === b.step && a.alter === b.alter && a.octave === b.octave;

const DUR_BY_CODE: Record<string, model.Duration> = {
  w: model.Duration.Whole,
  h: model.Duration.Half,
  q: model.Duration.Quarter,
  e: model.Duration.Eighth,
  s: model.Duration.Sixteenth,
  t: model.Duration.ThirtySecond,
  u: model.Duration.SixtyFourth,
  whole: model.Duration.Whole,
  half: model.Duration.Half,
  quarter: model.Duration.Quarter,
  eighth: model.Duration.Eighth,
  "16th": model.Duration.Sixteenth,
  "32nd": model.Duration.ThirtySecond,
  "64th": model.Duration.SixtyFourth,
};

/// "e." / "q" / "h" / "16th" / "eighth" → { duration, dots }
export function parseDurCode(raw: string | null | undefined): { duration: model.Duration; dots: number } | null {
  if (!raw) return null;
  const m = raw.trim().toLowerCase().match(/^([a-z0-9]+)(\.*)$/);
  if (!m) return null;
  const duration = DUR_BY_CODE[m[1]];
  if (duration === undefined) return null;
  return { duration, dots: Math.min(m[2].length, 2) };
}

export interface ResolvedDiff {
  target: NoteTarget | null;
  reason?: string;
}

/// 按摘要语义定位：measure → staff → 该谱表 document 顺序第 N 个 beat → 和弦成员
export function resolveDiffTarget(ctx: EditContext, diff: ReviewDiff): ResolvedDiff {
  const mm = ctx.measures[diff.bar - 1];
  if (!mm) return { target: null, reason: `小节 ${diff.bar} 超出谱文范围` };
  if (!mm.valid) return { target: null, reason: mm.reason ?? "该小节未通过结构校验" };

  const staffIndex = Math.max(0, (diff.staff ?? 1) - 1);
  // 该谱表 document 顺序的 beat 流：与 review.rs 摘要的 staff 分组一致
  const beats: WalkBeat[] = [];
  const allBeats = mm.voices.flatMap((v) => v.beats);
  for (const child of Array.from(mm.measureEl.children)) {
    if (child.localName !== "note" || CHILD(child, "chord").length) continue;
    const staff = Number(CHILD(child, "staff")[0]?.textContent ?? "1") - 1;
    if (staff !== staffIndex) continue;
    const wb = allBeats.find((b) => b.noteEls[0] === child);
    if (wb) beats.push(wb);
  }

  const beatIdx = (diff.beat ?? 1) - 1;
  const wb = beats[beatIdx];
  if (!wb) {
    return {
      target: null,
      reason: `小节 ${diff.bar} 谱表 ${staffIndex + 1} 没有第 ${beatIdx + 1} 个拍点（共 ${beats.length} 个）`,
    };
  }
  if (!wb.modelBeat) return { target: null, reason: "该拍点没有模型映射" };

  if (wb.kind === "rest") {
    return { target: { measure: mm, beat: wb, noteIndex: -1, note: null as unknown as model.Note } };
  }

  // 和弦内定位成员：from 给音名就按音名找，否则取第一个音
  let noteIndex = 0;
  const fromPitch = parsePitchName(diff.from);
  if (fromPitch) {
    const hit = wb.noteEls.findIndex((el) => samePitch(readPitch(el), fromPitch));
    if (hit >= 0) noteIndex = hit;
  }
  const note = wb.modelBeat.notes[noteIndex];
  if (!note) return { target: null, reason: "和弦成员在模型里不存在" };
  return { target: { measure: mm, beat: wb, noteIndex, note } };
}

const normalizeKind = (kind: string) =>
  kind.toLowerCase().replace(/[\s-]+/g, "_");

/**
 * 把一条复核差异落到 score-edit 操作上（模型 + DOM 同步改，操作本身已执行）。
 * 返回 journal 条目数组；失败返回 { error }。
 */
export function applyReviewDiff(
  ctx: EditContext,
  diff: ReviewDiff,
  api: AlphaTabApi,
): { entries: JournalEntry[] } | { error: string } {
  const { target, reason } = resolveDiffTarget(ctx, diff);
  if (!target) return { error: reason ?? "无法定位到谱面" };

  const kind = normalizeKind(diff.kind);
  const fail = (msg: string) => ({ error: msg });

  switch (kind) {
    case "pitch": {
      const expected = parsePitchName(diff.expected);
      const current = readPitch(target.beat.noteEls[target.noteIndex]);
      if (!expected) return fail(`无法解析期望音高「${diff.expected ?? ""}」`);
      if (!current) return fail("目标音符没有音高");
      const semitones = STEP_CHROMATIC[expected.step] + expected.alter - (STEP_CHROMATIC[current.step] + current.alter);
      const octaves = expected.octave - current.octave;
      const entry = opShiftPitch(ctx, target, semitones, octaves, api);
      return entry ? { entries: [entry] } : fail("音高修改未生效");
    }
    case "duration": {
      const spec = parseDurCode(diff.expected);
      if (!spec) return fail(`无法解析期望时值「${diff.expected ?? ""}」`);
      const entry = opSetDuration(ctx, target, spec.duration, spec.dots, api);
      return entry ? { entries: [entry] } : fail("时值修改未生效（三连音/装饰音不支持）");
    }
    case "to_rest":
    case "rest": {
      if (target.beat.kind !== "note") return fail("目标不是音符拍点");
      const entry = opToggleRest(ctx, target, api);
      return entry ? { entries: [entry] } : fail("转休止未生效");
    }
    case "to_note":
    case "note": {
      if (target.beat.kind !== "rest") return fail("目标不是休止拍点");
      const entry = opToggleRest(ctx, target, api);
      if (!entry) return fail("休止转音符未生效");
      return { entries: [entry] };
      // 期望音高在重 resolve 后由 applyExpectedPitch 二次修正
    }
    case "delete": {
      const entry = opDeleteNote(ctx, target, api);
      return entry ? { entries: [entry] } : fail("删除未生效");
    }
    default:
      return fail(`差异类型「${diff.kind}」不能自动应用`);
  }
}

/// to_note 的第二步：休止已转音符（默认取前一个音的音高），按 expected 音名再校正一次。
/// 必须在 ctx 重建后调用（转音符改变了模型与映射）。
export function applyExpectedPitch(
  ctx: EditContext,
  diff: ReviewDiff,
  api: AlphaTabApi,
): JournalEntry | null {
  if (normalizeKind(diff.kind) !== "to_note") return null;
  const expected = parsePitchName(diff.expected);
  if (!expected) return null;
  const { target } = resolveDiffTarget(ctx, diff);
  if (!target || target.beat.kind !== "note") return null;
  const current = readPitch(target.beat.noteEls[target.noteIndex]);
  if (!current || samePitch(current, expected)) return null;
  const semitones = STEP_CHROMATIC[expected.step] + expected.alter - (STEP_CHROMATIC[current.step] + current.alter);
  const octaves = expected.octave - current.octave;
  return opShiftPitch(ctx, target, semitones, octaves, api);
}

export type { Settings };
