/// 原图 ↔ 数字谱同步对照面板（五线谱 OMR 谱）。
///
/// 几何来自后端 score_bar_map：谱面版面分析（谱线→系统→小节线）+ 小节号等比分配，
/// PDF 谱由后端逐页渲染成 PNG（scores/<id>/renders/）。播放时把当前小节在原图上
/// 洗色高亮并滚动跟随；数字谱侧的当前小节由 alphaTab 光标本就负责。
///
/// 定位是估算：小节线检测 + 等比分配在"标题页/断开的系统"上会偏——warning 原样透出，
/// 用户仍可用小节跳转手动定位。

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, readAssetBlob, type BarPage } from "../lib/tauri";
import { useT } from "../lib/i18n";

interface Props {
  scoreId: string;
  /// 谱面模型的小节数（masterBars.length）；>0 才发请求
  barCount: number;
  /// 每系统谱表数（tracks[0].staves.length）；0 时后端读谱文 <staves>
  staves: number;
  /// 播放中的当前小节（masterBar.index，0 起；null = 未在播放）
  currentBar: number | null;
  invertScan: boolean;
  onToggleInvert: () => void;
  /// 版面分析失败时的兜底渲染（静态图/PDF iframe）
  fallback: React.ReactNode;
}

interface PageView extends BarPage {
  url: string;
}

export default function OriginalSyncPanel({
  scoreId,
  barCount,
  staves,
  currentBar,
  invertScan,
  onToggleInvert,
  fallback,
}: Props) {
  const t = useT();
  const barMap = useQuery({
    queryKey: ["barMap", scoreId, barCount, staves],
    queryFn: () => api.scoreBarMap(scoreId, barCount, staves),
    enabled: barCount > 0,
    staleTime: Infinity,
  });

  const pages = useQuery({
    queryKey: ["barMapPages", scoreId, barMap.data?.pages.map((p) => p.path).join("|")],
    queryFn: async (): Promise<PageView[]> =>
      Promise.all(
        (barMap.data?.pages ?? []).map(async (p) => ({
          ...p,
          url: URL.createObjectURL(await readAssetBlob(p.path)),
        })),
      ),
    enabled: !!barMap.data,
    staleTime: Infinity,
  });

  // 手动跳转的小节（1 起输入）；播放中让位给 currentBar
  const [jumpTo, setJumpTo] = useState("");
  const [manualBar, setManualBar] = useState<number | null>(null);
  const activeBar = currentBar ?? manualBar; // 0 起

  const barRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const lastScrolledBar = useRef<number | null>(null);
  useEffect(() => {
    if (activeBar === null || activeBar === lastScrolledBar.current) return;
    lastScrolledBar.current = activeBar;
    const el = barRefs.current.get(activeBar + 1);
    el?.scrollIntoView({
      block: "center",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [activeBar]);

  const totalBars = useMemo(
    () => pages.data?.reduce((n, p) => n + p.bars.length, 0) ?? 0,
    [pages.data],
  );

  const jump = (raw: string) => {
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < 1 || !totalBars) return;
    setManualBar(Math.min(n, totalBars) - 1);
  };

  return (
    <div className="max-h-[45%] shrink-0 overflow-hidden border-t border-hair bg-paper-dim/70">
      <div className="flex h-full max-h-full flex-col">
        <div className="flex items-center gap-2 px-3 pt-2 text-xs text-bind/60">
          <span>{t("原图对照")}</span>
          {totalBars > 0 && (
            <span className="flex items-center gap-1">
              <input
                value={jumpTo}
                onChange={(e) => setJumpTo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") jump(jumpTo);
                }}
                placeholder={t("小节")}
                aria-label={t("跳转到小节")}
                className="w-14 rounded border border-hair-strong bg-paper-bright px-1.5 py-0.5 text-right text-bind"
              />
              <button
                onClick={() => jump(jumpTo)}
                className="rounded border border-hair-strong px-1.5 py-0.5 hover:bg-paper-dim"
              >
                {t("跳转")}
              </button>
            </span>
          )}
          <span className="flex-1" />
          <button
            onClick={onToggleInvert}
            aria-pressed={invertScan}
            title={t("反色显示扫描件（夜读时黑纸白墨）")}
            className={`rounded border px-1.5 py-0.5 ${
              invertScan
                ? "border-ink/60 bg-ink/10 font-semibold text-ink"
                : "border-hair-strong text-bind/60 hover:bg-paper-dim"
            }`}
          >
            {t("反色")}
          </button>
        </div>

        {barMap.isLoading && (
          <div className="px-3 py-3 text-xs text-bind/55">{t("分析谱面版面…")}</div>
        )}
        {barMap.isError && (
          <div className="px-3 py-2 text-[11px] text-bind/60">
            {t("小节定位不可用")}:{String(barMap.error)}
          </div>
        )}

        {barMap.data && pages.data ? (
          <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
            {barMap.data.warnings.length > 0 && (
              <div className="mt-1 text-[10px] text-bind/45">
                {barMap.data.warnings.join("；")}
              </div>
            )}
            {pages.data.map((page, pi) => (
              <div key={page.path} className="relative mx-auto mt-2 w-full max-w-3xl">
                <img
                  src={page.url}
                  alt={t("原图第 {n} 页", { n: String(pi + 1) })}
                  className={`w-full rounded border border-hair ${invertScan ? "scan-invert" : ""}`}
                  draggable={false}
                />
                {page.bars.map((b) => {
                  const active = activeBar !== null && b.bar === activeBar + 1;
                  return (
                    <div
                      key={b.bar}
                      ref={(el) => {
                        if (el) barRefs.current.set(b.bar, el);
                        else barRefs.current.delete(b.bar);
                      }}
                      className={`absolute rounded-sm transition-colors ${
                        active ? "bg-ink/20 ring-1 ring-ink/60" : "bg-transparent"
                      }`}
                      style={{
                        left: `${(b.x / page.width) * 100}%`,
                        top: `${(b.y / page.height) * 100}%`,
                        width: `${(b.w / page.width) * 100}%`,
                        height: `${(b.h / page.height) * 100}%`,
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          !barMap.isLoading && <div className="min-h-0 flex-1 overflow-auto p-3">{fallback}</div>
        )}
      </div>
    </div>
  );
}
