import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type TempoRow, type TempoStatRow } from "../lib/tauri";
import { translate, useLang, useT } from "../lib/i18n";
import { useUi } from "../stores/ui";

const INSTRUMENT_LABEL: Record<string, string> = {
  piano: "钢琴",
  guitar: "吉他",
  other: "其他",
};

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

function fmtDuration(totalSeconds: number) {
  const lang = useLang.getState().lang;
  const tt = (k: string) => translate(lang, k);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.round((totalSeconds % 3600) / 60);
  if (h > 0) return `${h} ${tt("小时")} ${m} ${tt("分钟")}`;
  if (m > 0) return `${m} ${tt("分钟")}`;
  return `${totalSeconds} ${tt("秒")}`;
}

function fmtDay(day: string) {
  const d = new Date(`${day}T12:00:00`);
  return WEEKDAYS[d.getDay()];
}

/// 练习统计:近 7 天柱状图 + 每曲合计列表(附录式排版,与设置页同语言)
export default function StatsPage() {
  const t = useT();
  const stats = useQuery({ queryKey: ["practiceStats"], queryFn: () => api.list_practice_stats() });
  const daily = useQuery({ queryKey: ["practiceDaily"], queryFn: () => api.practice_daily(7) });

  const rows = stats.data ?? [];
  const week = daily.data ?? [];
  const maxDay = Math.max(1, ...week.map((d) => d.seconds));
  const weekTotal = week.reduce((sum, d) => sum + d.seconds, 0);

  // 补全近 7 天(没有练习的日子是 0,图才连续)
  const days: { day: string; seconds: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    days.push({ day: key, seconds: week.find((w) => w.day === key)?.seconds ?? 0 });
  }

  return (
    <div className="h-full overflow-auto p-6">
      <div className="max-w-2xl">
        <h1 className="font-disp text-xl font-black text-bind">{t("练习统计")}</h1>
        <div className="mt-3 border-t-4 border-double border-gold/45" />

        {/* 今日打卡：每日目标 + 连续天数 + 该练哪首 */}
        <GoalCard />

        {/* 近 7 天 */}
        <section className="border-b border-hair py-5">
          <div className="text-sm font-semibold text-bind">{t("近 7 天")}</div>
          <div className="mt-1 text-xs text-bind/60">
            {t("共 {t}", { t: fmtDuration(weekTotal) })}
          </div>
          <div className="mt-4 flex h-28 items-end gap-2" role="img" aria-label="近 7 天练习时长柱状图">
            {days.map((d) => (
              <div key={d.day} className="flex flex-1 flex-col items-center gap-1.5">
                <div className="flex h-20 w-full items-end rounded-t-md bg-paper-dim/60">
                  <div
                    className="w-full rounded-t-md bg-ink transition-[height] duration-300"
                    style={{ height: `${Math.max(4, (d.seconds / maxDay) * 100)}%` }}
                    title={`${d.day}:${fmtDuration(d.seconds)}`}
                  />
                </div>
                <span className="text-[10px] text-bind/55">{fmtDay(d.day)}</span>
              </div>
            ))}
          </div>
        </section>

        {/* 每曲合计 */}
        <section className="border-b border-hair py-5">
          <div className="text-sm font-semibold text-bind">{t("每曲合计")}</div>
          {stats.isLoading ? (
            <div className="mt-3 text-sm text-bind/55">{t("加载中…")}</div>
          ) : rows.length === 0 ? (
            <div className="mt-3 text-sm text-bind/55">
              {t("还没有练习记录——打开一首曲子播放就会开始累计。")}
            </div>
          ) : (
            <ul className="mt-2">
              {rows.map((r) => (
                <li
                  key={r.scoreId}
                  className="flex items-baseline justify-between gap-3 border-b border-hair py-3 last:border-0"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-bind">{r.title}</div>
                    <div className="mt-0.5 text-xs text-bind/55">
                      {INSTRUMENT_LABEL[r.instrument] ?? t("其他")} · {r.sessions} {t("次")} ·{" "}
                      {t("最近 {d}", { d: r.lastPlayedAt.slice(0, 10) })}
                    </div>
                  </div>
                  <div className="shrink-0 font-disp text-sm font-bold tabular-nums text-ink">
                    {fmtDuration(r.totalSeconds)}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 速度爬梯:每曲最快 BPM → 目标速度;点开看逐日爬升 */}
        <TempoLadder />
      </div>
    </div>
  );
}

/// 今日打卡：每日目标进度 + 连续天数 streak + 「今天该练哪首」推荐
function GoalCard() {
  const t = useT();
  const openScore = useUi((s) => s.openScore);
  const queryClient = useQueryClient();
  const goals = useQuery({ queryKey: ["practiceGoals"], queryFn: () => api.practice_goals() });
  const [editing, setEditing] = useState(false);
  const [goalInput, setGoalInput] = useState("");
  const g = goals.data;

  const saveGoal = async () => {
    const v = Math.max(0, Math.round(Number(goalInput) || 0));
    await api.setSetting("practice_goal_min", String(v)).catch(() => {});
    setEditing(false);
    queryClient.invalidateQueries({ queryKey: ["practiceGoals"] });
  };

  return (
    <section className="border-b border-hair py-5">
      <div className="flex items-baseline gap-3">
        <span className="text-sm font-semibold text-bind">{t("今日打卡")}</span>
        {g && g.streak > 0 && (
          <span className="rounded-full bg-gold/20 px-2 py-0.5 text-[11px] font-semibold text-ink">
            {t("连续 {n} 天", { n: String(g.streak) })}
          </span>
        )}
        <span className="flex-1" />
        {editing ? (
          <span className="flex items-center gap-1.5 text-xs text-bind/60">
            {t("每日目标")}
            <input
              type="number"
              min={0}
              value={goalInput}
              onChange={(e) => setGoalInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void saveGoal()}
              aria-label={t("每日目标分钟")}
              className="w-16 rounded-md border border-hair-strong bg-paper-bright px-1.5 py-0.5 text-xs text-bind outline-none focus:border-ink"
              autoFocus
            />
            {t("分钟")}
            <button
              onClick={() => void saveGoal()}
              className="rounded-md bg-ink px-2 py-0.5 text-[11px] font-semibold text-paper"
            >
              {t("保存")}
            </button>
          </span>
        ) : (
          <button
            onClick={() => {
              setGoalInput(String(g?.goalMin ?? 15));
              setEditing(true);
            }}
            className="text-xs text-bind/50 underline decoration-dotted underline-offset-2 hover:text-bind"
            title={t("点击修改每日目标")}
          >
            {t("目标 {n} 分钟/天", { n: String(g?.goalMin ?? 15) })}
          </button>
        )}
      </div>

      {g && (
        <>
          {/* 今日进度条 */}
          <div className="mt-3">
            <div className="h-2 overflow-hidden rounded-full bg-paper-dim/80">
              <div
                className={`h-full rounded-full transition-[width] duration-300 ${
                  g.todaySeconds >= g.goalMin * 60 ? "bg-gold" : "bg-ink"
                }`}
                style={{
                  width: `${Math.min(100, g.goalMin > 0 ? (g.todaySeconds / (g.goalMin * 60)) * 100 : 100)}%`,
                }}
              />
            </div>
            <div className="mt-1 text-xs text-bind/60">
              {g.goalMin > 0
                ? t("今天已练 {a} / {b} 分钟", {
                    a: String(Math.floor(g.todaySeconds / 60)),
                    b: String(g.goalMin),
                  })
                : t("今天已练 {a} 分钟", { a: String(Math.floor(g.todaySeconds / 60)) })}
            </div>
          </div>

          {/* 推荐：理由直接写出（最久没练 / 距目标 BPM 最近） */}
          <div className="mt-4">
            <div className="text-xs font-semibold text-bind/70">{t("今天该练哪首")}</div>
            {g.suggestions.length === 0 ? (
              <div className="mt-1.5 text-xs text-bind/50">{t("还没有可弹的曲子")}</div>
            ) : (
              <ul className="mt-1.5 space-y-1">
                {g.suggestions.map((s) => (
                  <li key={s.scoreId}>
                    <button
                      onClick={() => openScore(s.scoreId)}
                      className="flex w-full items-baseline gap-2 rounded-lg border border-hair bg-paper-dim/40 px-2.5 py-1.5 text-left hover:border-ink/30"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-bind">
                        {s.title}
                      </span>
                      <span className="shrink-0 text-[11px] text-bind/55">
                        {s.daysSince == null
                          ? t("还没练过")
                          : s.daysSince <= 0
                            ? t("今天练过了")
                            : t("{n} 天没练了", { n: String(s.daysSince) })}
                        {s.gapBpm != null &&
                          ` · ${t("距目标 BPM 还差 {n}", { n: String(s.gapBpm) })}`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/// 把带 BPM 的练习日志按日聚合出"当天最快速度"
function maxBpmByDay(rows: TempoRow[]): { day: string; bpm: number }[] {
  const byDay = new Map<string, number>();
  for (const r of rows) {
    const day = r.playedAt.slice(0, 10);
    const cur = byDay.get(day);
    if (cur === undefined || r.bpm > cur) byDay.set(day, r.bpm);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-10)
    .map(([day, bpm]) => ({ day, bpm }));
}

/// 速度爬梯:每曲一行(最快 BPM/目标进度),点击展开逐日柱状 + 目标虚线
function TempoLadder() {
  const t = useT();
  const tempoStats = useQuery({ queryKey: ["tempoStats"], queryFn: () => api.list_tempo_stats() });
  const [openId, setOpenId] = useState<string | null>(null);
  const rows = tempoStats.data ?? [];

  return (
    <section className="border-b border-hair py-5">
      <div className="text-sm font-semibold text-bind">{t("速度爬梯")}</div>
      {tempoStats.isLoading ? (
        <div className="mt-3 text-sm text-bind/55">{t("加载中…")}</div>
      ) : rows.length === 0 ? (
        <div className="mt-3 text-sm text-bind/55">
          {t("还没有速度记录——播放时会自动记录当前有效 BPM,也可在速度面板里设目标。")}
        </div>
      ) : (
        <ul className="mt-2">
          {rows.map((r) => (
            <TempoLadderRow
              key={r.scoreId}
              row={r}
              open={openId === r.scoreId}
              onToggle={() => setOpenId(openId === r.scoreId ? null : r.scoreId)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function TempoLadderRow({
  row,
  open,
  onToggle,
}: {
  row: TempoStatRow;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const detail = useQuery({
    queryKey: ["tempo", row.scoreId],
    queryFn: () => api.practice_tempo(row.scoreId, 30),
    enabled: open,
  });
  const days = maxBpmByDay(detail.data ?? []);
  const base = Math.min(row.maxBpm, row.targetBpm ?? Infinity, ...days.map((d) => d.bpm));
  const top = Math.max(row.maxBpm, row.targetBpm ?? 0, ...days.map((d) => d.bpm));
  // Y 轴从基准速度附近起算(不从 0),爬升才看得见;再留 6 BPM 余量
  const yMin = Math.max(0, Math.floor((base - 6) / 4) * 4);
  const yMax = Math.ceil((top + 6) / 4) * 4;
  const span = Math.max(1, yMax - yMin);
  const bpmToPct = (bpm: number) => `${Math.max(4, ((bpm - yMin) / span) * 100)}%`;
  const reached = row.targetBpm != null && row.maxBpm >= row.targetBpm;

  return (
    <li className="border-b border-hair py-3 last:border-0">
      <button
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-baseline justify-between gap-3 text-left"
      >
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-bind">{row.title}</div>
          <div className="mt-0.5 text-xs text-bind/55">
            {t("最快 {n} BPM", { n: String(row.maxBpm) })}
            {row.targetBpm != null
              ? reached
                ? ` · ${t("已到目标速度 🎯")}`
                : ` · ${t("目标 {n} BPM", { n: String(row.targetBpm) })}`
              : ""}
          </div>
        </div>
        {/* 目标进度条:最快/目标 压缩到一行 */}
        <div className="flex shrink-0 items-center gap-2">
          {row.targetBpm != null && (
            <div className="h-1.5 w-24 overflow-hidden rounded-full bg-paper-dim/80">
              <div
                className={`h-full rounded-full transition-[width] duration-300 ${
                  reached ? "bg-gold" : "bg-ink"
                }`}
                style={{ width: `${Math.min(100, (row.maxBpm / row.targetBpm) * 100)}%` }}
              />
            </div>
          )}
          <span className={`text-[10px] text-bind/40 transition ${open ? "rotate-90" : ""}`}>
            ▶
          </span>
        </div>
      </button>
      {open && (
        <div className="mt-3">
          {days.length === 0 ? (
            <div className="text-xs text-bind/50">{t("加载中…")}</div>
          ) : (
            <div className="relative" role="img" aria-label={`速度爬梯柱状图`}>
              {/* 目标虚线:画在柱状图同一坐标系里 */}
              {row.targetBpm != null && (
                <div
                  className="pointer-events-none absolute left-0 right-0 border-t border-dashed border-gold"
                  style={{ bottom: bpmToPct(row.targetBpm) }}
                  title={`${t("目标")} ${row.targetBpm} BPM`}
                />
              )}
              <div className="flex h-24 items-end gap-1.5">
                {days.map((d) => (
                  <div key={d.day} className="flex flex-1 flex-col items-center gap-1">
                    <div className="flex w-full items-end rounded-t-md bg-paper-dim/60" style={{ height: "100%" }}>
                      <div
                        className="w-full rounded-t-md bg-ink transition-[height] duration-300"
                        style={{ height: bpmToPct(d.bpm) }}
                        title={`${d.day}: ${d.bpm} BPM`}
                      />
                    </div>
                    <span className="text-[10px] tabular-nums text-bind/55">{d.day.slice(5)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
