import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/tauri";
import { useT } from "../lib/i18n";
import { IconMoon, IconSun } from "../components/icons";

const NIGHT_KEY = "scanscore.originalWindowNight";
const PREVIEWABLE = ["pdf", "png", "jpg"];

export default function OriginalWindowPage({ scoreId }: { scoreId: string }) {
  const t = useT();
  const [night, setNight] = useState(() => localStorage.getItem(NIGHT_KEY) === "1");
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const score = useQuery({
    queryKey: ["score", scoreId],
    queryFn: () => api.getScore(scoreId),
  });
  const s = score.data;
  const path = s ? (s.pages[0] ?? s.originalPath) : null;
  const previewable = !!s && PREVIEWABLE.includes(s.sourceType);
  const isPdf = path?.toLowerCase().endsWith(".pdf") ?? false;

  useEffect(() => {
    if (!path || !previewable) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    const lower = path.toLowerCase();
    const mime = isPdf ? "application/pdf" : lower.endsWith(".png") ? "image/png" : "image/jpeg";
    api
      .readScoreAsset(path)
      .then((bytes) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        setUrl(objectUrl);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, previewable, isPdf]);

  const toggleNight = () => {
    const next = !night;
    setNight(next);
    localStorage.setItem(NIGHT_KEY, next ? "1" : "0");
  };

  const message = score.isError
    ? t("原稿读取失败")
    : score.isSuccess && !s
      ? t("曲谱不存在")
      : s && !path
        ? t("没有原稿文件")
        : s && !previewable
          ? t("该格式无法在窗口内预览")
          : error
            ? t("原稿读取失败")
            : null;

  return (
    <div className={`flex h-full flex-col bg-paper text-bind ${night ? "night" : ""}`}>
      <header className="flex items-center gap-3 border-b border-hair px-5 py-3">
        <div className="min-w-0 flex-1 truncate text-sm font-semibold">
          {s?.title ?? ""} · {t("原稿")}
        </div>
        <button
          onClick={toggleNight}
          aria-label={night ? t("切换到日间看谱") : t("切换到夜间看谱")}
          className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-hair-strong px-2.5 py-1.5 text-sm text-bind/80 hover:bg-paper-dim"
        >
          {night ? <IconSun size={13} /> : <IconMoon size={13} />}
          {night ? t("日间") : t("夜间")}
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {message ? (
          <div className="grid h-full place-items-center text-sm text-spot-fail">{message}</div>
        ) : !url ? (
          <div className="grid h-full place-items-center text-sm text-bind/55">{t("加载原稿…")}</div>
        ) : isPdf ? (
          <iframe src={url} title={t("原稿")} className={`h-full w-full ${night ? "scan-invert" : ""}`} />
        ) : (
          <img
            src={url}
            alt={t("原稿")}
            className={`mx-auto my-4 block max-w-full ${night ? "scan-invert" : ""}`}
          />
        )}
      </div>
    </div>
  );
}
