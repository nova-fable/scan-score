// 伴奏（鼓 + 贝斯 + 和弦垫）：把伴奏作为额外 MIDI 事件注入「谱子本身生成的 MidiFile」，
// 再 player.loadMidiFile 整体替换播放数据——tick 轴与原谱完全一致，所以光标、
// A-B 循环、变速、等弹门控全部照旧生效（变拍不错拍就是这么来的）。
// 恢复原版播放 = api.loadMidiForScore() 重新生成。

import { AlphaTabApi, midi, model } from "@coderline/alphatab";

/// alphaTab 时值约定：1920 tick = 全音符（四分音符 480）
const QUARTER = 480;
const PERCUSSION = 9; // GM 打击乐通道
const BASS_CH = 14;
const PAD_CH = 15;
// GM：Fingered Bass=33，Warm Pad=89
const BASS_PROGRAM = 33;
const PAD_PROGRAM = 89;
// GM 打击乐音符号
const KICK = 36;
const SNARE = 38;
const HIHAT = 42;

export interface AccompOptions {
  drums: boolean;
  bass: boolean;
  pad: boolean;
  /// 0.0-1.0，打到各通道的 CC7
  volume: number;
}

export const DEFAULT_ACCOMP: AccompOptions = { drums: true, bass: true, pad: true, volume: 0.55 };

/// 谱子已占用的 MIDI 通道（避免伴奏通道与主谱撞车）
function usedChannels(score: model.Score): Set<number> {
  const used = new Set<number>();
  for (const t of score.tracks) {
    const info = t.playbackInfo;
    for (const ch of [info.primaryChannel, info.secondaryChannel]) {
      if (ch != null) used.add(ch);
    }
  }
  return used;
}

/// 挑一个未被占用的通道；want 优先（如鼓必须 9），被占则从备选中找
function pickChannel(want: number, used: Set<number>, fallbacks: number[]): number | null {
  if (!used.has(want)) return want;
  for (const f of fallbacks) if (!used.has(f)) return f;
  return null;
}

function addNote(
  file: midi.MidiFile,
  tick: number,
  channel: number,
  key: number,
  vel: number,
  dur: number,
) {
  file.addEvent(new midi.NoteOnEvent(0, tick, channel, key, vel));
  file.addEvent(new midi.NoteOffEvent(0, tick + Math.max(1, dur), channel, key, 0));
}

/// 小节和声估计：本小节出现的音高类集合 + 最低音（低音根音候选）
function barHarmony(score: model.Score, barIndex: number): { pcs: number[]; root: number } | null {
  const pcs = new Set<number>();
  let root = 127;
  let found = false;
  for (const track of score.tracks) {
    for (const staff of track.staves) {
      const bar = staff.bars[barIndex];
      if (!bar) continue;
      for (const voice of bar.voices) {
        for (const beat of voice.beats) {
          for (const n of beat.notes) {
            if (n.isDead) continue;
            found = true;
            pcs.add(n.realValue % 12);
            if (n.realValue < root) root = n.realValue;
          }
        }
      }
    }
  }
  return found ? { pcs: [...pcs], root } : null;
}

export interface AccompaniedMidi {
  file: midi.MidiFile;
  /// 实际使用的伴奏通道（鼓/贝斯/垫可能被谱子挤到备选通道，音量控制要用它）
  channels: number[];
}

/// 生成注入了伴奏事件的 MidiFile（基于谱子原生成结果 + 每个播放出现区间的事件）
export function buildAccompaniedMidi(
  api: AlphaTabApi,
  opts: AccompOptions = DEFAULT_ACCOMP,
): AccompaniedMidi | null {
  const score = api.score;
  if (!score || !api.tickCache) return null;
  const file = new midi.MidiFile();
  new midi.MidiFileGenerator(score, null, new midi.AlphaSynthMidiFileHandler(file)).generate();

  const used = usedChannels(score);
  const drumCh = opts.drums ? pickChannel(PERCUSSION, used, []) : null;
  const bassCh = opts.bass ? pickChannel(BASS_CH, used, [13, 12, 11]) : null;
  const padCh = opts.pad ? pickChannel(PAD_CH, used, [11, 12, 13]) : null;
  const channels = [drumCh, bassCh, padCh].filter((c): c is number => c != null);
  const cc = Math.round(Math.max(0, Math.min(1, opts.volume)) * 127);

  // 通道初始化：音色 + 音量（tick 0）
  if (bassCh != null) {
    file.addEvent(new midi.ProgramChangeEvent(0, 0, bassCh, BASS_PROGRAM));
    file.addEvent(new midi.ControlChangeEvent(0, 0, bassCh, midi.ControllerType.VolumeCoarse, cc));
  }
  if (padCh != null) {
    file.addEvent(new midi.ProgramChangeEvent(0, 0, padCh, PAD_PROGRAM));
    file.addEvent(new midi.ControlChangeEvent(0, 0, padCh, midi.ControllerType.VolumeCoarse, Math.round(cc * 0.7)));
  }
  if (drumCh != null) {
    // 关键：打击乐通道必须先有一条 ProgramChange，否则其首个 NoteOn 落在
    // 合成器通道初始化窗口内会把整个文件渲染成静音（实测 alphaTab 1.8）
    file.addEvent(new midi.ProgramChangeEvent(0, 0, drumCh, 0));
    file.addEvent(new midi.ControlChangeEvent(0, 0, drumCh, midi.ControllerType.VolumeCoarse, cc));
  }

  // tickCache.masterBars 是「播放时间轴上的出现区间」——反复记号展开后每遍都有独立条目
  for (const mb of api.tickCache.masterBars) {
    const start = mb.start;
    const end = mb.end;
    if (end - start < QUARTER / 2) continue; // 过短的残片跳过
    const num = mb.masterBar.timeSignatureNumerator;
    const den = mb.masterBar.timeSignatureDenominator;
    const barTicks = num * ((4 * QUARTER) / den);

    if (drumCh != null) {
      // kick: 1、3 拍；snare: 2、4 拍；hihat: 八分音网格
      addNote(file, start, drumCh, KICK, 95, QUARTER / 4);
      if (num >= 4) addNote(file, start + 2 * QUARTER, drumCh, KICK, 90, QUARTER / 4);
      addNote(file, start + QUARTER, drumCh, SNARE, 85, QUARTER / 4);
      if (num >= 4) addNote(file, start + 3 * QUARTER, drumCh, SNARE, 85, QUARTER / 4);
      else if (num >= 2) addNote(file, start + QUARTER, drumCh, SNARE, 85, QUARTER / 4);
      for (let off = 0; off < barTicks; off += QUARTER / 2) {
        addNote(file, start + off, drumCh, HIHAT, off % QUARTER === 0 ? 65 : 45, QUARTER / 8);
      }
    }

    const harmony = barHarmony(score, mb.masterBar.index);
    if (harmony) {
      if (bassCh != null) {
        const bass = Math.max(28, Math.min(55, harmony.root - 12));
        addNote(file, start, bassCh, bass, 80, Math.min(barTicks / 2, end - start - 10));
        if (barTicks > QUARTER) {
          addNote(file, start + Math.floor(barTicks / 2), bassCh, bass + 7 > 60 ? bass : bass + 7, 70, Math.floor(barTicks / 2) - 10);
        }
      }
      if (padCh != null) {
        // 和弦垫：首拍音高类堆成和弦（12 平均律取低八度，力度轻）
        const tones = harmony.pcs.slice(0, 3).map((pc) => 48 + pc);
        for (const k of tones) {
          addNote(file, start, padCh, k, 42, Math.min(barTicks, end - start) - 15);
        }
      }
    }
  }
  return { file, channels };
}

/// alphaTab 的 midiLoaded 是「带值的」事件：MIDI 已加载时，新订阅者会被**同步**回调一次。
/// 所以回调里不能引用还没初始化的 const（TDZ），也不能把「旧 MIDI 的那次同步回调」
/// 当成「新 MIDI 加载完成」——那会把播放位置恢复到错误的时刻。
/// 判据：回调触发时 unsub 还没赋值 = 订阅期间的同步回调（旧 MIDI），忽略；
/// 赋值之后再触发 = 新 MIDI 加载完成，此时才恢复播放位置并退订。
function onMidiLoaded(api: AlphaTabApi, onLoaded: () => void): () => void {
  let unsub: (() => void) | null = null;
  const handler = () => {
    if (unsub === null) return; // 订阅期间的同步回调（旧 MIDI），忽略
    unsub();
    onLoaded();
  };
  unsub = api.midiLoaded.on(handler);
  return () => unsub?.();
}

/// 开伴奏：注入事件并整体替换播放 midi（光标/循环 tick 轴不变），然后恢复播放位置。
/// 返回实际使用的伴奏通道（供音量控制），失败返回 null。
export function enableAccompaniment(api: AlphaTabApi, opts: AccompOptions = DEFAULT_ACCOMP): number[] | null {
  const tick = api.player?.tickPosition ?? 0;
  const built = buildAccompaniedMidi(api, opts);
  if (!built || !api.player) return null;
  onMidiLoaded(api, () => {
    if (api.player) api.player.tickPosition = tick;
  });
  api.player.loadMidiFile(built.file);
  return built.channels;
}

/// 关伴奏：重新生成原始谱 midi 并恢复位置
export function disableAccompaniment(api: AlphaTabApi): void {
  const tick = api.player?.tickPosition ?? 0;
  onMidiLoaded(api, () => {
    if (api.player) api.player.tickPosition = tick;
  });
  api.loadMidiForScore();
}
