import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Get a file, and give up on a connection that has gone quiet instead of waiting for it. A new try carries on where the last
 * one stopped. `progress` hears how many bytes there are so far, and in all.
 */
export async function download(url: string, sha256: string, signal: AbortSignal, progress: (done: number, total: number) => void, quiet = 20_000) {
  // ponytail: kept in memory, so quitting starts over. Fine for 40 MB; write to a file for anything much larger.
  let chunks: Buffer[] = [];
  let done = 0;
  for (let tries = 1; ; tries++) {
    const silence = new AbortController();
    const timer = setTimeout(() => silence.abort(new Error(`nothing arrived for ${quiet / 1000} seconds, after ${done} bytes`)), quiet);
    try {
      const response = await fetch(url, { headers: done ? { range: `bytes=${done}-` } : {}, signal: AbortSignal.any([signal, silence.signal]) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      if (response.status !== 206) [chunks, done] = [[], 0]; // It sends the whole file again.
      const total = done + Number(response.headers.get("content-length"));
      for await (const chunk of response.body) {
        timer.refresh();
        chunks.push(Buffer.from(chunk));
        done += chunk.length;
        if (response.status === 206) tries = 1; // It is getting somewhere.
        progress(done, total);
      }
      if (done < total) throw new Error(`stopped at ${done} of ${total} bytes`);
      break;
    } catch (error) {
      if (signal.aborted || tries >= 4) throw error;
      await sleep(tries * 500, undefined, { signal });
    } finally {
      clearTimeout(timer);
    }
  }
  const file = Buffer.concat(chunks);
  const actual = createHash("sha256").update(file).digest("hex");
  if (actual !== sha256) throw new Error(`damaged: sha256 ${actual}`);
  return file;
}
