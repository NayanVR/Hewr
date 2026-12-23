import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";

const home = mkdtempSync(join(tmpdir(), "hewr-test-"));
process.env.HEWR_DATA_DIR = join(home, "data");
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.ANTHROPIC_API_KEY = "sk-ant-from-the-shell";
const git = await import("./git.ts");
const { childEnv } = await import("./env.ts");
const { serve } = await import("./serve.ts");
after(() => rmSync(home, { recursive: true, force: true }));

test("undo restores files, and can itself be undone", async () => {
  const cwd = mkdtempSync(join(home, "repo-"));
  const file = join(cwd, "a.txt");
  writeFileSync(file, "one");
  await git.init(cwd);
  writeFileSync(file, "two");
  writeFileSync(join(cwd, "b.txt"), "new");
  const second = await git.save(cwd, "Second");
  assert.equal(second?.files, 2);
  assert.equal(await git.save(cwd, "Nothing"), null);

  writeFileSync(file, "unsaved");
  await git.restore(cwd, await git.parentOf(cwd, second!.sha), "Back");
  assert.equal(readFileSync(file, "utf8"), "one");
  assert.throws(() => readFileSync(join(cwd, "b.txt")));

  const all = await git.versions(cwd);
  assert.deepEqual(all.map((v) => v.label), ["Back", "Unsaved changes", "Second", "Blank app"]);
  await git.restore(cwd, all[1]!.sha, "Forward");
  assert.equal(readFileSync(file, "utf8"), "unsaved");
});

test("a key in the user's shell never reaches Claude", () => {
  assert.equal(childEnv().ANTHROPIC_API_KEY, undefined);
});

test("only a client with the token gets answers", async () => {
  const token = "t".repeat(43);
  const server = await serve(token);
  const ask = (given: string) =>
    new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/?connectionParams=1`);
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(JSON.stringify({ method: "connectionParams", data: { token: given } }));
        ws.send(JSON.stringify({ id: 1, method: "query", params: { path: "projects.list" } }));
      });
      ws.on("message", (raw) => {
        resolve(JSON.parse(String(raw)));
        ws.close();
      });
    });
  assert.equal((await ask("wrong")).error.data.code, "UNAUTHORIZED");
  assert.deepEqual((await ask(token)).result.data, []);
  server.close();
});
