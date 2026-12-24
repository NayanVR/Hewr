import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect, Fiber } from "effect";
import type { Target } from "./preview.ts";
import { cleanUp, fakeApp, freePort } from "./fake.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-preview-"))); // Windows gives a shortened name.
process.env.HEWR_DATA_DIR = join(home, "data");
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
const preview = await import("./preview.ts");
const { closePreview, previewState } = preview;
const restartPreview = (project: Target) => Effect.runPromise(preview.restartPreview(project));
const openPreview = (project: Target) => Effect.runPromise(preview.openPreview(project));
const { exec, killAll } = await import("./proc.ts");
afterEach(() => closePreview("app"));
after(() => {
  killAll("SIGKILL");
  cleanUp(home);
});

async function newApp(): Promise<Target> {
  const path = mkdtempSync(join(home, "app-"));
  fakeApp(path);
  return { id: "app", path, port: await freePort() };
}
const urlOf = (project: Target) => `http://127.0.0.1:${project.port}`;

test("closing a preview that is still starting keeps it closed", async () => {
  const project = await newApp();
  const opening = openPreview(project);
  await sleep(100);
  assert.equal(previewState("app").phase, "starting");
  closePreview("app");
  await opening;
  await sleep(900);
  assert.equal(previewState("app").phase, "idle");
  await assert.rejects(fetch(urlOf(project)));
});

test("restarting keeps the app's address", async () => {
  const project = await newApp();
  await openPreview(project);
  assert.equal(previewState("app").url, urlOf(project));
  await restartPreview(project);
  assert.equal(previewState("app").url, urlOf(project));
});

test("whoever waits for a preview also waits through a restart", async () => {
  const project = await newApp();
  const first = openPreview(project);
  await sleep(100);
  void restartPreview(project);
  await first;
  assert.equal(previewState("app").phase, "ready");
});

test("a preview that dies says so, and can be opened again", async () => {
  const project = await newApp();
  writeFileSync(join(project.path, "crash"), "");
  await openPreview(project);
  assert.equal(previewState("app").phase, "ready");
  await sleep(500);
  assert.deepEqual(previewState("app"), { phase: "failed", url: null, error: "The preview stopped." });
  rmSync(join(project.path, "crash"));
  await openPreview(project);
  assert.equal(previewState("app").phase, "ready");
});

test("interrupting a command stops the process, even one that ignores being asked", async () => {
  const pidFile = join(home, "pid");
  const script = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const fiber = Effect.runFork(exec(process.execPath, ["-e", script]));
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(100); // It ignores being asked only once it is running.
  const began = Date.now();
  await Effect.runPromise(Fiber.interrupt(fiber));
  if (process.platform !== "win32") assert.ok(Date.now() - began >= 2_500); // Windows does not ask first.
  assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0));
});
