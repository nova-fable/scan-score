import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

/// 独立原稿窗口的 URL 参数：index.html?original=<scoreId>
export const originalWindowScoreId = () => new URLSearchParams(window.location.search).get("original");

export async function openOriginalWindow(scoreId: string, title: string) {
  const label = `original-${scoreId}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) return existing.setFocus();
  const win = new WebviewWindow(label, {
    url: `index.html?original=${encodeURIComponent(scoreId)}`,
    title: title ? `${title} · 原稿 · ScanScore` : "ScanScore",
    width: 1000,
    height: 760,
    minWidth: 480,
    minHeight: 360,
  });
  await new Promise<void>((resolve, reject) => {
    win.once("tauri://created", () => resolve());
    win.once("tauri://error", (e) => reject(new Error(String(e.payload))));
  });
}
