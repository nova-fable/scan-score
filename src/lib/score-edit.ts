/// 音符纠错编辑：MusicXML DOM ↔ alphaTab 模型的双向映射与编辑操作。
///
/// alphaTab 的 MusicXML importer 不在模型上留任何 XML 溯源，也没有 MusicXML 导出器，
/// 所以"点谱面改音符、写回 score.xml"必须自建映射。做法：
/// 1. 按 importer 的确定性顺序语义走查归一化后的 DOM（<chord/> 并入前一 beat、
///    gap 补 placeholder beat、<backup> 只回退游标、grace 也是 beat）；
/// 2. 每个小节把走查结果与实际加载的模型逐 beat 比对（beat 数 / 音符数 / rest / grace /
///    placeholder 种类），全部一致才允许编辑该小节——**匹配不过的小节禁编辑**，
///    宁可少改不能改错；
/// 3. 每个编辑操作同时改模型（即时重绘）和 DOM（落盘真源），并记入可撤销 journal；
/// 4. 保存前对已编辑的 DOM 重新走查、与已编辑模型全谱重校验，一致才序列化上传。
///
/// voice 定位不用"预测 importer 的 voice packing 规则"，而是按内容在模型里搜索匹配
/// （该 staff 的每个 voice 逐个试，全等才取）——绕开 packing 的不确定性，匹配由事实决定。

import { model, type Settings } from "@coderline/alphatab";

/// alphaTab 内部 tick：四分音符 = 480（MidiUtils.QuarterTime）
const TICKS_PER_QUARTER = 480;
/// 全音符 ticks（1920）；Duration 枚举值是"分母"式（1=全音符、4=四分音符）
const WHOLE_TICKS = 1920;

const CHILD = (el: Element, name: string) =>
  Array.from(el.children).filter((c) => c.localName === name);

const num = (v: string | null | undefined) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// ---------------------------------------------------------------------------
// 音高拼写（最小拼写规则：升号优先，来自 XML 音高本身，不做 MIDI 猜测）
// ---------------------------------------------------------------------------

const STEP_CHROMATIC: Record<string, number> = {
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
};
const CHROMATIC_STEP: [string, number][] = [
  ["C", 0], ["C", 1], ["D", 0], ["D", 1], ["E", 0], ["F", 0], ["F", 1],
  ["G", 0], ["G", 1], ["A", 0], ["A", 1], ["B", 0], ["B", 1],
];

export interface Pitch {
  step: string;
  alter: number;
  octave: number;
}

export function pitchName(p: Pitch): string {
  const acc = p.alter > 0 ? "#".repeat(p.alter) : p.alter < 0 ? "b".repeat(-p.alter) : "";
  return `${p.step}${acc}${p.octave}`;
}

export function readPitch(el: Element): Pitch | null {
  const pitch = CHILD(el, "pitch")[0];
  if (!pitch) return null;
  const step = CHILD(pitch, "step")[0]?.textContent ?? "";
  if (!(step in STEP_CHROMATIC)) return null;
  return {
    step,
    alter: num(CHILD(pitch, "alter")[0]?.textContent),
    octave: num(CHILD(pitch, "octave")[0]?.textContent),
  };
}

function chromaticOf(p: Pitch): number {
  return STEP_CHROMATIC[p.step] + p.alter;
}

/// 半音移动后按升号优先重新拼写（Eb+1→E、Bb-1→A、B+1→下一八度 C）
export function shiftPitch(p: Pitch, semitones: number, octaves = 0): Pitch {
  let chr = chromaticOf(p) + semitones;
  let octave = p.octave + octaves;
  while (chr < 0) {
    chr += 12;
    octave -= 1;
  }
  while (chr > 11) {
    chr -= 12;
    octave += 1;
  }
  const [step, alter] = CHROMATIC_STEP[chr];
  return { step, alter, octave };
}

/// alphaTab Note 的音高约定（dry-run 用真实 OMR 产物核对过）：
/// tone 0=C…11=B；octave = MusicXML octave + 1（realValue = octave*12 + tone，MIDI C4=60）。
/// offset 不写死：建映射时从第一对（XML 音高, 模型音符）实测得出，防移调乐器/约定变化。
function applyPitchToModel(note: model.Note, p: Pitch, octaveOffset: number) {
  note.octave = p.octave + octaveOffset;
  note.tone = STEP_CHROMATIC[p.step] + p.alter;
}

// ---------------------------------------------------------------------------
// 映射数据结构
// ---------------------------------------------------------------------------

export type WalkBeatKind = "note" | "rest" | "grace";

export interface WalkBeat {
  kind: WalkBeatKind;
  /// XML <note> 元素：index 0 是头，其余是 <chord/> 成员；rest 为空
  noteEls: Element[];
  modelBeat: model.Beat | null;
}

export interface VoiceMap {
  staffIndex: number;
  /// 按内容匹配到的模型 voice 下标
  voiceIndex: number;
  beats: WalkBeat[];
}

export interface MeasureMap {
  measureIndex: number;
  trackIndex: number;
  measureEl: Element;
  /// 该小节有效 divisions（写 <duration> 用）
  divisions: number;
  voices: VoiceMap[];
  valid: boolean;
  reason?: string;
}

export interface EditContext {
  doc: Document;
  score: model.Score;
  measures: MeasureMap[];
  /// 模型 Beat → 映射入口（点击谱面时反查）
  beatMap: Map<model.Beat, { measure: MeasureMap; beat: WalkBeat }>;
  /// 模型 octave 相对 MusicXML octave 的偏移（实测，通常为 1）
  pitchOctaveOffset: number;
}

// ---------------------------------------------------------------------------
// 走查 + 校验
//
// 与 alphaTab MusicXmlImporter 的 beat 创建序列对齐（core.mjs _parseNote）：
// 非 chord 的 <note> 开新 beat；<chord/> 并入「最后创建的真实 beat」（无论
// voice/staff）；grace 也是 beat；rest 是 notes 为空的 beat。
//
// importer 还会因 gap 补 isEmpty 占位 beat（游标/displayEnd 过渡链 + consolidate
// 补位决定，精确复刻过于脆弱）。占位 beat 没有音符、不可编辑，所以**匹配和映射都
// 把两侧的占位全部过滤掉**，只对真实 beat 序列做全等比对——gap 语义由此不参与走查，
// <backup>/<forward>/游标也无需跟踪。
// ---------------------------------------------------------------------------

interface RawBeat {
  kind: WalkBeatKind;
  /// XML <note>：index 0 是头，其余是 <chord/> 成员
  noteEls: Element[];
  staffIndex: number;
  voiceRaw: string;
}

interface WalkedMeasure {
  measureEl: Element;
  beats: RawBeat[];
  divisions: number;
}

/// 走查一个 <part> 的全部小节，产出真实 beat 流（document 顺序，不分 voice）
function walkPart(part: Element): WalkedMeasure[] {
  const out: WalkedMeasure[] = [];
  let divisions = 1;
  let lastBeat: RawBeat | null = null; // importer 的 _lastBeat：最后创建的真实 beat（跨小节）

  for (const measureEl of CHILD(part, "measure")) {
    const beats: RawBeat[] = [];
    for (const child of Array.from(measureEl.children)) {
      if (child.localName === "attributes") {
        const d = num(CHILD(child, "divisions")[0]?.textContent);
        if (d > 0) divisions = d;
        continue;
      }
      // backup/forward 只影响 importer 的游标与占位 beat，不影响真实 beat 序列
      if (child.localName !== "note") continue;

      const isChord = CHILD(child, "chord").length > 0;
      const isGrace = CHILD(child, "grace").length > 0;
      const isRest = CHILD(child, "rest").length > 0;

      if (isChord && lastBeat) {
        // importer：chord 成员并入 _lastBeat（无论 voice/staff）
        lastBeat.noteEls.push(child);
        continue;
      }

      const beat: RawBeat = {
        kind: isGrace ? "grace" : isRest ? "rest" : "note",
        noteEls: [child],
        staffIndex: Math.max(0, num(CHILD(child, "staff")[0]?.textContent) - 1),
        voiceRaw: CHILD(child, "voice")[0]?.textContent?.trim() || "1",
      };
      beats.push(beat);
      lastBeat = beat;
    }
    out.push({ measureEl, beats, divisions });
  }
  return out;
}

/// 真实 beat 序列全等比对（占位/空拍已过滤）：beat 数、grace 种类、每拍音符数一致才认
function matchVoice(walkBeats: RawBeat[], voice: model.Voice): boolean {
  return debugCompare(walkBeats, voice) === null;
}

/// 诊断用：不匹配时返回差异描述，匹配返回 null
function debugCompare(walkBeats: RawBeat[], voice: model.Voice): string | null {
  const mb = voice.beats.filter((b) => b.isEmpty !== true);
  if (walkBeats.length !== mb.length) {
    return `len walk=${walkBeats.length} model=${mb.length} (raw=${voice.beats.length})`;
  }
  for (let i = 0; i < walkBeats.length; i++) {
    const w = walkBeats[i];
    const m = mb[i];
    if ((w.kind === "grace") !== (m.graceType !== model.GraceType.None)) {
      return `beat${i}: grace walk=${w.kind} model=${m.graceType}`;
    }
    // 休止：模型侧没有 Note 对象，只要求模型确为空拍（noteEls 存的是 XML <note>，恒为 1）
    if (w.kind === "rest") {
      if (m.notes.length !== 0) return `beat${i}: rest but model has ${m.notes.length} notes`;
    } else if (w.noteEls.length !== m.notes.length) {
      return `beat${i}: notes walk=${w.noteEls.length} model=${m.notes.length}`;
    }
  }
  return null;
}

/// 诊断用（探针/dry-run）：对某小节重放走查分组并打印与每个候选 voice 的比对结果
export function debugMeasure(ctx: EditContext, measureIndex: number): string[] {
  const lines: string[] = [];
  const mm = ctx.measures[measureIndex];
  if (!mm || !mm.measureEl.parentElement) return ["无该小节"];
  const part = mm.measureEl.parentElement;
  const walked = walkPart(part)[measureIndex];
  if (!walked) return ["走查无该小节"];
  const byVoice = new Map<string, RawBeat[]>();
  for (const b of walked.beats) {
    const key = `${b.staffIndex}\u0000${b.voiceRaw}`;
    (byVoice.get(key) ?? byVoice.set(key, []).get(key)!).push(b);
  }
  for (const [key, walkBeats] of byVoice) {
    const staffIndex = Number(key.split("\u0000")[0]);
    const voiceRaw = key.split("\u0000")[1];
    lines.push(
      `walkGroup s${staffIndex}/v${voiceRaw}: ${walkBeats
        .map((b) => `${b.kind}(${b.noteEls.length})`)
        .join(",")}`,
    );
    const modelBar = ctx.score.tracks[mm.trackIndex]?.staves?.[staffIndex]?.bars[measureIndex];
    if (!modelBar) {
      lines.push(`  ✗ 模型无 staff${staffIndex} bar${measureIndex}`);
      continue;
    }
    modelBar.voices.forEach((v, vi) => {
      const diff = debugCompare(walkBeats, v);
      lines.push(
        `  vs staff${staffIndex} voice[${vi}] beats[${v.beats
          .map((b) => `${b.notes.length}n${b.isEmpty ? ",empty" : ""}`)
          .join(",")}]: ${diff ?? "MATCH"}`,
      );
    });
  }
  return lines;
}

/// 逐小节建立映射并校验。多 part 文档（合并未生效的合法多乐器谱）按 part 顺序映射 track。
export function buildEditContext(doc: Document, score: model.Score): EditContext {
  const root = doc.documentElement;
  const parts = CHILD(root, "part");
  const measures: MeasureMap[] = [];
  const beatMap = new Map<model.Beat, { measure: MeasureMap; beat: WalkBeat }>();

  parts.forEach((part, trackIndex) => {
    walkPart(part).forEach(({ measureEl, beats, divisions }, measureIndex) => {
      // (staffIndex, voiceRaw) → beats（保持 document 顺序）
      const byVoice = new Map<string, RawBeat[]>();
      for (const b of beats) {
        const key = `${b.staffIndex}\u0000${b.voiceRaw}`;
        (byVoice.get(key) ?? byVoice.set(key, []).get(key)!).push(b);
      }

      const staff = score.tracks[trackIndex]?.staves;
      const bar = staff?.[0]?.bars[measureIndex];
      const voices: VoiceMap[] = [];
      let valid = !!bar;
      let reason = bar ? undefined : "模型里没有对应小节";

      if (valid) {
        for (const [key, walkBeats] of byVoice) {
          const staffIndex = Number(key.split("\u0000")[0]);
          const modelBar = staff?.[staffIndex]?.bars[measureIndex];
          if (!modelBar) {
            valid = false;
            reason = `小节 ${measureIndex + 1}：谱表 ${staffIndex + 1} 在模型里不存在`;
            break;
          }
          // 内容匹配：不预测 voice packing，逐个候选 voice 全等比对
          const voiceIndex = modelBar.voices.findIndex((v) => matchVoice(walkBeats, v));
          if (voiceIndex < 0) {
            valid = false;
            reason = `小节 ${measureIndex + 1}：结构与识别模型不一致（voice ${key.split("\u0000")[1]}）`;
            break;
          }
          const modelVoice = modelBar.voices[voiceIndex];
          // 模型侧同样滤掉 isEmpty 占位后按序对齐
          const modelBeats = modelVoice.beats.filter((b) => b.isEmpty !== true);
          voices.push({
            staffIndex,
            voiceIndex,
            beats: walkBeats.map((wb, i) => ({
              kind: wb.kind,
              noteEls: wb.noteEls,
              modelBeat: modelBeats[i] ?? null,
            })),
          });
        }
      }

      const mm: MeasureMap = {
        measureIndex,
        trackIndex,
        measureEl,
        divisions,
        voices,
        valid,
        reason,
      };
      for (const v of voices) {
        for (const b of v.beats) {
          if (b.modelBeat) beatMap.set(b.modelBeat, { measure: mm, beat: b });
        }
      }
      measures.push(mm);
    });
  });

  // octave 偏移实测：第一对「XML 音高 ↔ 模型音符」的 octave 差（缺省 1 = importer 约定）
  let pitchOctaveOffset = 1;
  outer: for (const mm of measures) {
    for (const v of mm.voices) {
      for (const b of v.beats) {
        if (b.kind !== "note" || !b.modelBeat || !b.modelBeat.notes.length) continue;
        const xml = readPitch(b.noteEls[0]);
        if (xml) {
          pitchOctaveOffset = b.modelBeat.notes[0].octave - xml.octave;
          break outer;
        }
      }
    }
  }

  return { doc, score, measures, beatMap, pitchOctaveOffset };
}

/// 点击的模型音符 → 映射目标（measure 未过校验 / 映射缺失返回 null）
export interface NoteTarget {
  measure: MeasureMap;
  beat: WalkBeat;
  noteIndex: number;
  note: model.Note;
}

export function resolveNote(ctx: EditContext, note: model.Note): NoteTarget | null {
  const entry = ctx.beatMap.get(note.beat);
  if (!entry || !entry.measure.valid || !entry.beat.modelBeat) return null;
  const noteIndex = note.beat.notes.indexOf(note);
  if (noteIndex < 0 || noteIndex >= entry.beat.noteEls.length) return null;
  return { measure: entry.measure, beat: entry.beat, noteIndex, note };
}

/// 点击的休止 beat → 映射目标（休止转音符用；note beat 交给 resolveNote）
export function resolveRestBeat(ctx: EditContext, beat: model.Beat): NoteTarget | null {
  const entry = ctx.beatMap.get(beat);
  if (!entry || !entry.measure.valid || !entry.beat.modelBeat) return null;
  if (beat.notes.length !== 0) return null;
  if (entry.beat.kind !== "rest") return null;
  return { measure: entry.measure, beat: entry.beat, noteIndex: -1, note: null as unknown as model.Note };
}

// ---------------------------------------------------------------------------
// 编辑操作：模型 + DOM 同步改，journal 可撤销
// ---------------------------------------------------------------------------

export interface JournalEntry {
  label: string;
  undo: (ctx: EditContext) => void;
}

/// 编辑后重算模型链位（displayStart/duration）并重绘谱面。撤销也走这里。
export function refreshScore(ctx: EditContext, api: { settings: Settings; render: () => void }) {
  ctx.score.finish(api.settings);
  api.render();
}

const refresh = refreshScore;

function setNotePitchXml(el: Element, p: Pitch, doc: Document) {
  const pitch = CHILD(el, "pitch")[0];
  if (!pitch) return;
  const step = CHILD(pitch, "step")[0];
  if (step) step.textContent = p.step;
  let alter = CHILD(pitch, "alter")[0];
  if (p.alter === 0) {
    alter?.remove();
  } else {
    if (!alter) {
      alter = doc.createElement("alter");
      pitch.insertBefore(alter, CHILD(pitch, "octave")[0] ?? null);
    }
    alter.textContent = String(p.alter);
  }
  const oct = CHILD(pitch, "octave")[0];
  if (oct) oct.textContent = String(p.octave);
}

/// 改音高（±半音 / ±八度）。返回 undo 条目；操作本身已完成。
export function opShiftPitch(
  ctx: EditContext,
  target: NoteTarget,
  semitones: number,
  octaves: number,
  api: Parameters<typeof refresh>[1],
): JournalEntry | null {
  const el = target.beat.noteEls[target.noteIndex];
  const before = readPitch(el);
  if (!before) return null;
  const after = shiftPitch(before, semitones, octaves);

  setNotePitchXml(el, after, ctx.doc);
  applyPitchToModel(target.note, after, ctx.pitchOctaveOffset);
  refresh(ctx, api);

  return {
    label: `音高 ${pitchName(before)} → ${pitchName(after)}`,
    undo: (c) => {
      setNotePitchXml(el, before, c.doc);
      applyPitchToModel(target.note, before, c.pitchOctaveOffset);
    },
  };
}

const DURATION_LABELS: { d: model.Duration; label: string }[] = [
  { d: model.Duration.Whole, label: "1/1" },
  { d: model.Duration.Half, label: "1/2" },
  { d: model.Duration.Quarter, label: "1/4" },
  { d: model.Duration.Eighth, label: "1/8" },
  { d: model.Duration.Sixteenth, label: "1/16" },
  { d: model.Duration.ThirtySecond, label: "1/32" },
  { d: model.Duration.SixtyFourth, label: "1/64" },
];
export const durationChoices = DURATION_LABELS;

/// 改时值（含附点；三连音/装饰音 beat 不支持，调用方先把 UI 关掉）。
/// Duration 枚举值是"分母"式（1=全音符、4=四分音符），ticks = 1920/值。
/// importer 会给每个普通 beat 设 overrideDisplayDuration（优先于 duration/dots 参与
/// displayDuration 计算），所以模型侧必须同步改它，否则谱面宽度不变。
/// chord 成员的 <note> 各自带 duration/type/dot，必须一起改。
export function opSetDuration(
  ctx: EditContext,
  target: NoteTarget,
  duration: model.Duration,
  dots: number,
  api: Parameters<typeof refresh>[1],
): JournalEntry | null {
  const modelBeat = target.beat.modelBeat!;
  // importer 给非 tuplet beat 写 -1（_calculateDuration 仅在 denominator>0 时套 tuplet）
  if (modelBeat.tupletDenominator > 1) return null;
  if (target.beat.kind === "grace") return null;

  const typeNames: Record<number, string> = {
    [model.Duration.Whole]: "whole",
    [model.Duration.Half]: "half",
    [model.Duration.Quarter]: "quarter",
    [model.Duration.Eighth]: "eighth",
    [model.Duration.Sixteenth]: "16th",
    [model.Duration.ThirtySecond]: "32nd",
    [model.Duration.SixtyFourth]: "64th",
  };
  const typeName = typeNames[duration];
  if (!typeName) return null;

  const before = {
    duration: modelBeat.duration,
    dots: modelBeat.dots,
    overrideDisplayDuration: modelBeat.overrideDisplayDuration,
    xml: target.beat.noteEls.map((el) => ({
      el,
      duration: CHILD(el, "duration")[0]?.textContent ?? null,
      type: CHILD(el, "type")[0]?.textContent ?? null,
      dots: CHILD(el, "dot").length,
    })),
  };

  const tickFactor = dots === 1 ? 1.5 : 1;
  const newTicks = Math.round((WHOLE_TICKS / Number(duration)) * tickFactor);
  // XML <duration> 单位是 divisions（每四分音符）：ticks → divisions 换算
  const xmlDuration = Math.round((newTicks / TICKS_PER_QUARTER) * target.measure.divisions);
  for (const el of target.beat.noteEls) {
    const d = CHILD(el, "duration")[0];
    if (d) d.textContent = String(xmlDuration);
    let type = CHILD(el, "type")[0];
    if (!type) {
      type = ctx.doc.createElement("type");
      el.appendChild(type);
    }
    type.textContent = typeName;
    for (const dot of CHILD(el, "dot")) dot.remove();
    for (let i = 0; i < dots; i++) {
      const dot = ctx.doc.createElement("dot");
      // <dot> 在 <type> 之后（schema 顺序：dot 紧跟 type）
      type.after(dot);
    }
  }
  modelBeat.duration = duration;
  modelBeat.dots = dots;
  modelBeat.overrideDisplayDuration = newTicks;
  modelBeat.updateDurations();
  refresh(ctx, api);

  return {
    label: `时值 → ${typeName}${dots ? ` +${dots} 附点` : ""}`,
    undo: (c) => {
      for (const s of before.xml) {
        const d = CHILD(s.el, "duration")[0];
        if (d && s.duration !== null) d.textContent = s.duration;
        const t = CHILD(s.el, "type")[0];
        if (t && s.type !== null) t.textContent = s.type;
        for (const dot of CHILD(s.el, "dot")) dot.remove();
        for (let i = 0; i < s.dots; i++) {
          const dot = c.doc.createElement("dot");
          (CHILD(s.el, "type")[0] ?? s.el.lastElementChild)?.after(dot);
        }
      }
      modelBeat.duration = before.duration;
      modelBeat.dots = before.dots;
      if (before.overrideDisplayDuration !== undefined) {
        modelBeat.overrideDisplayDuration = before.overrideDisplayDuration;
      } else {
        delete modelBeat.overrideDisplayDuration;
      }
      modelBeat.updateDurations();
    },
  };
}

/// 删除音符：和弦里删单个成员；单音 beat 整个删除（beat 从 voice 里摘除）
export function opDeleteNote(
  ctx: EditContext,
  target: NoteTarget,
  api: Parameters<typeof refresh>[1],
): JournalEntry | null {
  const el = target.beat.noteEls[target.noteIndex];
  const modelBeat = target.beat.modelBeat!;
  const voice = modelBeat.voice;
  const beatIndex = voice.beats.indexOf(modelBeat);
  if (beatIndex < 0) return null;
  const nextSibling = el.nextSibling;

  const wholeBeat = target.beat.noteEls.length === 1 && !CHILD(el, "chord").length;
  // 删和弦头时下一个成员会被提升为头（<chord/> 摘除）；undo 必须把标记还回去，
  // 否则成员在 XML 里变成独立 beat，与模型（音符并回同一拍）失配
  const promoteEl = target.noteIndex === 0 ? (target.beat.noteEls[1] ?? null) : null;
  const promotedChordEl = promoteEl ? (CHILD(promoteEl, "chord")[0] ?? null) : null;

  // DOM
  if (wholeBeat) {
    el.remove();
  } else if (promoteEl) {
    promotedChordEl?.remove();
    el.remove();
  } else {
    el.remove();
  }

  // 模型
  if (wholeBeat) {
    voice.beats.splice(beatIndex, 1);
  } else {
    modelBeat.removeNote(target.note);
  }
  refresh(ctx, api);

  return {
    label: wholeBeat ? "删除音符" : "删除和弦音",
    undo: () => {
      if (wholeBeat) {
        voice.beats.splice(beatIndex, 0, modelBeat);
      } else {
        modelBeat.addNote(target.note);
      }
      if (promoteEl && promotedChordEl) {
        // <chord/> 在 <note> 子元素里必须位于 <pitch> 之前（schema 顺序）
        promoteEl.insertBefore(promotedChordEl, promoteEl.firstChild);
      }
      if (nextSibling?.parentNode) {
        nextSibling.parentNode.insertBefore(el, nextSibling);
      } else {
        el.parentNode?.appendChild(el);
      }
    },
  };
}

/// 音符 ↔ 休止符。休止转音符时默认取同 voice 里前一个实音符的音高（没有则 C4），
/// 转完可以用 ±半音 / ±八度微调。
export function opToggleRest(
  ctx: EditContext,
  target: NoteTarget,
  api: Parameters<typeof refresh>[1],
): JournalEntry | null {
  const modelBeat = target.beat.modelBeat!;
  const head = target.beat.noteEls[0];
  if (!head) return null;
  const doc = ctx.doc;

  if (target.beat.kind === "rest") {
    // 休止 → 音符：默认音高 = 同 voice 前一个实音符
    let pitch: Pitch = { step: "C", alter: 0, octave: 4 };
    const voiceBeats = modelBeat.voice.beats;
    for (let i = voiceBeats.indexOf(modelBeat) - 1; i >= 0; i--) {
      const n = voiceBeats[i]?.notes[0];
      if (n) {
        const xmlBeats = target.measure.voices.find((v) =>
          v.beats.some((b) => b.modelBeat === voiceBeats[i]),
        );
        const xmlBeat = xmlBeats?.beats.find((b) => b.modelBeat === voiceBeats[i]);
        const p = xmlBeat?.noteEls[0] ? readPitch(xmlBeat.noteEls[0]) : null;
        if (p) pitch = p;
        break;
      }
    }

    const restEl = CHILD(head, "rest")[0];
    const pitchEl = doc.createElement("pitch");
    const step = doc.createElement("step");
    step.textContent = pitch.step;
    pitchEl.appendChild(step);
    if (pitch.alter !== 0) {
      const alter = doc.createElement("alter");
      alter.textContent = String(pitch.alter);
      pitchEl.appendChild(alter);
    }
    const oct = doc.createElement("octave");
    oct.textContent = String(pitch.octave);
    pitchEl.appendChild(oct);
    if (restEl) head.replaceChild(pitchEl, restEl);
    else head.insertBefore(pitchEl, head.firstChild);

    const note = new model.Note();
    applyPitchToModel(note, pitch, ctx.pitchOctaveOffset);
    modelBeat.addNote(note);
    refresh(ctx, api);
    return {
      label: `休止 → ${pitchName(pitch)}`,
      undo: (c) => {
        const p = CHILD(head, "pitch")[0];
        if (p) {
          const r = c.doc.createElement("rest");
          p.replaceWith(r);
        }
        modelBeat.removeNote(note);
      },
    };
  }

  // 音符 → 休止：和弦整体转，成员元素移除
  const removedPitch = readPitch(head);
  if (!removedPitch) return null;
  const removedMembers = target.beat.noteEls.slice(1).map((el) => ({ el, next: el.nextSibling }));
  const pitchEl = CHILD(head, "pitch")[0];
  const restEl = doc.createElement("rest");
  if (pitchEl) head.replaceChild(restEl, pitchEl);
  for (const { el } of removedMembers) el.remove();
  CHILD(head, "tie").forEach((t) => t.remove());

  const removedNotes = [...modelBeat.notes];
  for (const n of removedNotes) modelBeat.removeNote(n);
  refresh(ctx, api);
  return {
    label: `音符 → 休止`,
    undo: (c) => {
      const r = CHILD(head, "rest")[0];
      if (r) {
        const p = c.doc.createElement("pitch");
        const step = c.doc.createElement("step");
        step.textContent = removedPitch.step;
        p.appendChild(step);
        if (removedPitch.alter !== 0) {
          const alter = c.doc.createElement("alter");
          alter.textContent = String(removedPitch.alter);
          p.appendChild(alter);
        }
        const oct = c.doc.createElement("octave");
        oct.textContent = String(removedPitch.octave);
        p.appendChild(oct);
        r.replaceWith(p);
      }
      for (const n of removedNotes) modelBeat.addNote(n);
      for (const { el, next } of removedMembers) {
        if (next?.parentNode) next.parentNode.insertBefore(el, next);
        else el.parentNode?.appendChild(el);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 保存前全谱重校验 + 序列化
// ---------------------------------------------------------------------------

export function validateAndSerialize(
  ctx: EditContext,
): { ok: true; xml: string } | { ok: false; error: string } {
  const fresh = buildEditContext(ctx.doc, ctx.score);
  const bad = fresh.measures.find((m) => !m.valid);
  if (bad) {
    return { ok: false, error: bad.reason ?? `小节 ${bad.measureIndex + 1} 校验未通过` };
  }
  return { ok: true, xml: new XMLSerializer().serializeToString(ctx.doc) };
}
