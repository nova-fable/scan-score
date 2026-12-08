// 等我弹门控探针：用真实 OMR score.xml 的小节音集合验证 WaitGate。
// 场景：设门 → 弹对（命中集合 ≥N 个音）→ 解锁；弹错（集合外音）→ 不放行。
// 跑法：node tools/probe_wait_gate.ts [score.xml 路径]
import { readFileSync } from "node:fs";
import { WaitGate, WAIT_NEED } from "../src/lib/wait-gate.ts";

const path =
  process.argv[2] ??
  `${process.env.HOME}/Library/Application Support/com.dsjerry.scan-score/scores/ca2670f9-6cb9-4a39-9b3d-8f1a8a15ac60/score.xml`;

// 从 MusicXML 抽「每小节的音高集合」（realValue = (octave+1)*12 + semitone，与 alphaTab 模型一致）
const SEMI: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function barPitchSets(xml: string): Set<number>[] {
  const sets: Set<number>[] = [];
  let cur = new Set<number>();
  for (const m of xml.matchAll(/<measure\b[\s\S]*?(<\/measure>|$)/g)) {
    cur = new Set<number>();
    for (const n of m[0].matchAll(/<note\b[^>]*>[\s\S]*?<\/note>|<note\b[^>]*\/>/g)) {
      const body = n[0];
      if (body.includes("<rest/>") || body.includes("<rest ")) continue;
      const pitch = body.match(/<pitch>[\s\S]*?<\/pitch>/);
      if (!pitch) continue;
      const step = pitch[0].match(/<step>([A-G])<\/step>/)?.[1];
      const oct = Number(pitch[0].match(/<octave>(-?\d+)<\/octave>/)?.[1]);
      const alter = Number(pitch[0].match(/<alter>(-?\d+)<\/alter>/)?.[1] ?? 0);
      if (!step || Number.isNaN(oct)) continue;
      cur.add((oct + 1) * 12 + SEMI[step] + alter);
    }
    sets.push(cur);
  }
  return sets;
}

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "✓" : "✗"} ${name}`);
}

const xml = readFileSync(path, "utf8");
const sets = barPitchSets(xml);
console.log(`score.xml: ${sets.length} bars; pitch sets:`);
console.log(sets.slice(0, 8).map((s, i) => `  bar${i + 1}: [${[...s].join(",")}]`).join("\n"));

// ── 场景 A：弹对 → 放行（8 小节连续演示）
console.log("\nA. 弹对放行（连续 8 小节）");
const g = new WaitGate();
const played = Math.min(8, sets.length);
let unlocked = 0;
for (let i = 0; i < played; i++) {
  const armed = g.arm(i, sets[i]);
  if (sets[i].size === 0) {
    check(`bar ${i + 1} 空集不设门`, !armed && !g.armed);
    continue;
  }
  check(`bar ${i + 1} 设门`, armed && g.armed && g.bar === i);
  // 模拟弹奏：把该小节的音逐个弹出（聚簇）
  const notes = [...sets[i]];
  let r: "unlocked" | "waiting" | null = null;
  for (const p of notes) {
    r = g.feed([p]);
    if (r === "unlocked") break;
  }
  if (r === "unlocked") unlocked++;
  check(`bar ${i + 1} 弹 ${Math.min(notes.length, WAIT_NEED)} 个内解锁`, r === "unlocked" && !g.armed);
}
console.log(`  → ${unlocked}/${played} bars unlocked`);

// ── 场景 B：弹错 → 不放行
console.log("\nB. 弹错不放行");
const bar = sets.findIndex((s) => s.size >= WAIT_NEED);
const set = sets[bar];
g.arm(bar, set);
const wrongs = [10, 20, 30, 40, 50].filter((p) => !set.has(p));
let r: "unlocked" | "waiting" | null = null;
for (const p of wrongs) r = g.feed([p]);
check(`bar ${bar + 1} 全弹谱外音 → 仍等待`, r === "waiting" && g.armed && g.got === 0);
// 混弹：部分对音 + 错音，命中数未达阈值仍不放行
const some = [...set].slice(0, WAIT_NEED - 1);
for (const p of some) r = g.feed([p, 99]);
check(`${WAIT_NEED - 1} 个对音+错音混弹 → 未达 ${WAIT_NEED} 仍等待`, r === "waiting" && g.armed && g.got === WAIT_NEED - 1);
r = g.feed([...set].slice(WAIT_NEED - 1, WAIT_NEED));
check(`补第 ${WAIT_NEED} 个对音 → 解锁`, r === "unlocked" && !g.armed);

// ── 场景 C：单音小节 need=1，一弹即放；重复弹同一音只计一次
console.log("\nC. 边界");
g.arm(0, new Set([60]));
check("单音小节 need=1", g.need === 1 && g.armed);
check("一弹即放", g.feed([60]) === "unlocked");
g.arm(1, new Set([60, 64, 67, 72]));
check("同音重复不算两次", g.feed([60, 60, 60]) === "waiting" && g.got === 1);
check("和弦齐弹一簇解锁", g.feed([64, 67, 72]) === "unlocked");
g.arm(2, new Set());
check("空小节不设门", !g.armed);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
