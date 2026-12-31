import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Effect } from "effect";
import { cleanUp } from "./fake.ts";
import { fakeCloudflare } from "./cloudflare.fake.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-signin-"))); // Windows gives a shortened name.
const fake = await fakeCloudflare();
process.env.HEWR_DATA_DIR = home;
process.env.HEWR_PROJECTS_DIR = process.env.HEWR_DATA_DIR;
process.env.HEWR_CLOUDFLARE_URL = fake.url;
const parts = await import("./parts.ts");
const cloudflare = await import("./cloudflare.ts");
const { signIn, START } = await import("./signin.ts");
const run = Effect.runPromise;
const project = { id: "00000000-0000-4000-8000-000000000001", path: home };
const file = join(home, "cloudflare.json");
const age = () => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires: Date.now() }));
const nothing = () => {};

after(() => {
  fake.close();
  cleanUp(home);
});

test("signing in connects, stays connected, and disconnecting ends it at Cloudflare too", async () => {
  let page = Promise.resolve("");
  const view = await run(parts.signIn(project, (url) => (page = fetch(url).then((r) => r.text()))));
  assert.equal(view.problem, null);
  assert.equal(view.account, "My shop");
  assert.match(await page, /Hewr is connected/);
  assert.match(fake.signedIn.scope, /offline_access/);

  // Many asking at once use up only one renewal.
  const first = cloudflare.connection()!;
  age();
  const all = await Promise.all([1, 2, 3].map(() => run(cloudflare.current)));
  assert.equal(new Set(all.map((c) => c!.token)).size, 1);
  assert.notEqual(all[0]!.token, first.token);
  assert.equal(cloudflare.connection()!.refresh, fake.signedIn.refresh);
  await run(cloudflare.list(all[0]!, "hewr-")); // Refused with an old token.

  assert.equal((await run(parts.disconnect(project))).account, null);
  while (fake.signedIn.refresh) await new Promise((r) => setTimeout(r, 10));
});

test("a sign-in that Cloudflare ended asks to connect again; no internet does not", async () => {
  await run(signIn((url) => void fetch(url)));
  age();
  const { refresh } = fake.signedIn;
  const { fetch: real } = globalThis;
  globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
  await assert.rejects(run(cloudflare.current), /couldn’t be reached/).finally(() => (globalThis.fetch = real));
  assert.equal(cloudflare.connection()!.refresh, refresh);
  fake.signedIn.refresh = "";
  await assert.rejects(run(cloudflare.current), /Connect again/);
  assert.equal(cloudflare.connection(), null);
});

test("domains are only asked for when someone brings one, and stopping that keeps the sign-in", async () => {
  await run(signIn((url) => void fetch(url)));
  assert.doesNotMatch(fake.signedIn.scope, /dns/);
  assert.equal((await run(parts.status(project))).domains, false);
  const stopped = run(parts.signIn(project, () => void run(parts.disconnect(project)), "domains"));
  assert.equal((await stopped).account, "My shop");
  assert.equal((await run(parts.signIn(project, (url) => void fetch(url), "domains"))).domains, true);
  assert.match(fake.signedIn.scope, /zone\.read dns\.write/);
  age();
  assert.equal((await run(cloudflare.current))!.domains, true);
  // A subdomain needs something else, and what was allowed before stays.
  const both = await run(parts.signIn(project, (url) => void fetch(url), "pages"));
  assert.deepEqual([both.domains, both.pages], [true, true]);
  // Unticked on Cloudflare's page: connected, but it says what is missing.
  fake.signedIn.leaveOut = "page.write";
  const less = await run(parts.signIn(project, (url) => void fetch(url), "pages"));
  fake.signedIn.leaveOut = "";
  assert.deepEqual([less.account, less.domains, less.pages], ["My shop", true, false]);
  assert.match(less.problem!.text, /without the permission/);
  await run(parts.disconnect(project));
});

test("saying no, an answer to something else, stopping, and starting over", async () => {
  const back = (query: string) => fetch(`${START}callback?${query}`);
  const no = run(
    parts.signIn(project, async (url) => {
      assert.equal((await back("code=stolen&state=guess")).status, 400); // Ignored: still waiting.
      const there = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
      await back(`error=access_denied&state=${there.searchParams.get("state")}`);
    }),
  );
  assert.match((await no).problem!.text, /wasn’t allowed in/);

  let opened = Promise.withResolvers<void>();
  const left = run(parts.signIn(project, () => opened.resolve()));
  await opened.promise;
  opened = Promise.withResolvers<void>();
  const second = run(parts.signIn(project, () => opened.resolve()));
  assert.equal((await left).problem, null);
  await opened.promise;
  const stopped = await run(parts.disconnect(project));
  assert.equal(stopped.account, null);
  assert.equal((await second).problem, null);

  const other = createServer();
  await new Promise<void>((resolve) => other.listen(8976, "127.0.0.1", resolve));
  assert.match((await run(parts.signIn(project, nothing))).problem!.text, /Another program/);
  other.close();
});
