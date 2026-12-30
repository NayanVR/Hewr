import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { download } from "./download.ts";

const file = randomBytes(300_000);
const sha = createHash("sha256").update(file).digest("hex");
const never = new AbortController().signal;

async function serving(answer: RequestListener, work: (url: string) => Promise<void>) {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("a download that goes quiet, or is cut off, carries on where it stopped", async () => {
  const asked: number[] = [];
  await serving(
    (req, res) => {
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
      asked.push(from);
      res.writeHead(from ? 206 : 200, { "content-length": file.length - from });
      if (asked.length === 1) return void res.write(file.subarray(0, 100_000)); // Then silence.
      if (asked.length === 2) return void res.write(file.subarray(from, 200_000), () => setTimeout(() => res.destroy(), 50));
      res.end(file.subarray(from));
    },
    async (url) => {
      const seen: number[] = [];
      const got = await download(url, sha, never, (done, total) => {
        assert.equal(total, file.length);
        seen.push(done);
      }, 300);
      assert.ok(got.equals(file));
      assert.deepEqual(asked, [0, 100_000, 200_000]);
      assert.deepEqual(seen, seen.toSorted((a, b) => a - b), "progress never goes back");
      assert.equal(seen.at(-1), file.length);
    },
  );
});

test("a connection that never answers ends with an error, and a damaged file is refused", async () => {
  let tries = 0;
  await serving(() => void tries++, (url) => assert.rejects(download(url, sha, never, () => {}, 100), /nothing arrived/));
  assert.equal(tries, 4);
  await serving((_req, res) => void res.end(randomBytes(1_000)), (url) => assert.rejects(download(url, sha, never, () => {}), /damaged/));
});
