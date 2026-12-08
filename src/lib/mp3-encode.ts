/// WAV → MP3 编码：ffmpeg.wasm 单线程 core（约 32MB，首次导出 MP3 才实例化）。
///
/// core 不能放在 public/ 再用绝对路径 import：@ffmpeg/ffmpeg 的 worker 是 module worker，
/// 走 `await import(coreURL)`；Vite dev 拒绝把 /public 下的文件当模块导入
/// （"This file is in /public and will be copied as-is ... should not be imported"），
/// 导出 MP3 直接报错。改用 `?url` 让 Vite 把 npm 包里的 core/wasm 当资源发出来：
/// dev 下同源可 import，打包后落到 assets/，仓库里也不用再塞 32MB 二进制。

import { FFmpeg } from "@ffmpeg/ffmpeg";
import coreUrl from "@ffmpeg/core?url";
import wasmUrl from "@ffmpeg/core/wasm?url";

let instance: FFmpeg | null = null;
let loading: Promise<FFmpeg> | null = null;

export function loadFfmpeg(): Promise<FFmpeg> {
  if (instance) return Promise.resolve(instance);
  loading ??= (async () => {
    const ff = new FFmpeg();
    await ff.load({
      coreURL: coreUrl,
      wasmURL: wasmUrl,
    });
    instance = ff;
    return ff;
  })();
  return loading;
}

/// 16-bit PCM WAV → MP3（libmp3lame VBR -q:a 4 ≈ 165kbps，听感接近 192k CBR）
/// onProgress 0-1；返回 MP3 字节。
export async function wavToMp3(
  wav: Uint8Array,
  onProgress?: (ratio: number) => void,
): Promise<Uint8Array> {
  const ff = await loadFfmpeg();
  const onProg = ({ progress }: { progress: number }) => {
    onProgress?.(Math.max(0, Math.min(1, progress)));
  };
  ff.on("progress", onProg);
  try {
    await ff.writeFile("in.wav", wav);
    const code = await ff.exec(["-i", "in.wav", "-codec:a", "libmp3lame", "-q:a", "4", "out.mp3"]);
    if (code !== 0) throw new Error(`ffmpeg exit ${code}`);
    const data = await ff.readFile("out.mp3");
    if (typeof data === "string") throw new Error("unexpected text output");
    return data;
  } finally {
    ff.off("progress", onProg);
    await ff.deleteFile("in.wav").catch(() => {});
    await ff.deleteFile("out.mp3").catch(() => {});
  }
}
