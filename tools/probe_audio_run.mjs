// CDP 驱动 headless Chrome 跑 tools/probe_audio_export/index.html，轮询 #result 文本。
// 用法: node tools/probe_audio_run.mjs [url] [timeout_ms]
const url = process.argv[2] ?? "http://localhost:8931/index.html";
const timeoutMs = Number(process.argv[3] ?? 180000);

const list = await (await fetch("http://localhost:9222/json")).json();
let page = list.find((t) => t.type === "page");
if (!page) {
  const t = await (await fetch("http://localhost:9222/json/new?about:blank", { method: "PUT" })).json();
  page = t;
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
  }
};
await new Promise((res) => (ws.onopen = res));
await send("Page.enable");
await send("Page.navigate", { url });

const deadline = Date.now() + timeoutMs;
let text = "";
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  const r = await send("Runtime.evaluate", {
    expression: `document.getElementById("result")?.textContent ?? ""`,
    returnByValue: true,
  });
  text = r.result?.value ?? "";
  if (/DONE|ERROR/.test(text)) break;
}
console.log(text);
const dumpPath = process.argv[5];
if (dumpPath) {
  const r = await send("Runtime.evaluate", {
    expression: `window.__mp3_b64 ?? ""`,
    returnByValue: true,
  });
  const { writeFileSync } = await import("fs");
  writeFileSync(dumpPath, Buffer.from(r.result?.value ?? "", "base64"));
  console.log("dumped:", dumpPath, Buffer.from(r.result?.value ?? "", "base64").length, "bytes");
}
const shotPath = process.argv[4];
if (shotPath) {
  const shot = await send("Page.captureScreenshot", { format: "png" });
  const { writeFileSync } = await import("fs");
  writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
  console.log("screenshot:", shotPath);
}
ws.close();
process.exit(/DONE/.test(text) ? 0 : 1);
