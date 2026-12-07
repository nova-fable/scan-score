// 「等我弹」门控：播放到小节边界暂停，弹出该小节 ≥N 个正确音（按小节音高集合判定）
// 才解锁继续。有意不做逐拍内容匹配（重复音型不可区分，见 AGENTS.md 跟随练习一节），
// 只要求命中集合内至少 need 个不同音高——节奏型门控，命中即放。
export const WAIT_NEED = 3;

export class WaitGate {
  /// 当前门对应的小节号（-1 = 无门）
  bar = -1;
  /// 已命中的不同音高数
  got = 0;
  /// 解锁所需命中数
  need = 0;
  private barSet = new Set<number>();
  private gotSet = new Set<number>();

  get armed(): boolean {
    return this.bar >= 0;
  }

  /// 设门；小节水集合为空返回 false（不设门，直接过）
  arm(bar: number, pitches: ReadonlySet<number>, need = WAIT_NEED): boolean {
    if (pitches.size === 0) return false;
    this.bar = bar;
    this.barSet = new Set(pitches);
    this.gotSet.clear();
    this.got = 0;
    this.need = Math.min(need, this.barSet.size);
    return true;
  }

  /// 喂一串实际弹出的音高（一次聚簇）。armed 时返回 "unlocked"|"waiting"；无门返回 null
  feed(pitches: number[]): "unlocked" | "waiting" | null {
    if (!this.armed) return null;
    for (const p of pitches) {
      if (this.barSet.has(p)) this.gotSet.add(p);
    }
    this.got = this.gotSet.size;
    if (this.got >= this.need) {
      this.clear();
      return "unlocked";
    }
    return "waiting";
  }

  clear(): void {
    this.bar = -1;
    this.barSet.clear();
    this.gotSet.clear();
    this.got = 0;
    this.need = 0;
  }
}
