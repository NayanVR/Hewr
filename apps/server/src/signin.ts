import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import { Effect } from "effect";
import { CLIENT, connect, connection, loginUrl, tokens } from "./cloudflare.ts";
import { explain, Problem } from "./problem.ts";

/**
 * Connecting by signing in on Cloudflare's own page, in the user's browser. Cloudflare sends the browser back to this
 * computer with a one-time code. It is worthless without `verifier`, which never leaves this process until it is traded in.
 */

/** Registered with Cloudflare to the letter, port included. */
const PORT = 8976;
export const START = `http://localhost:${PORT}/`;
const BACK = `${START}callback`;
/** Exactly what was ticked for Hewr at Cloudflare. `offline_access` lets Hewr stay connected. */
const SCOPE = "workers-scripts.admin queues.write workers-r2.write account-settings.read offline_access";
/** Only for someone who brings a domain: it reaches every domain they have. Must be ticked for Hewr at Cloudflare as well, as optional. */
const FOR_DOMAINS = "zone.read dns.write";
/** Only for someone who uses a subdomain. Ticked in the same way. */
const FOR_PAGES = "page.write";
const PATIENCE = 10 * 60_000;

type Answer = { code: string; tell: (text: string) => void };
let stop: (() => Promise<void>) | null = null;
/** Stop waiting for the browser. False when nothing was. */
export const cancel = () => {
  const waiting = stop !== null;
  void stop?.();
  return waiting;
};

const page = (response: ServerResponse, status: number, text: string) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
  response.end(`<!doctype html><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><title>Hewr</title>
<body style="font:18px/1.5 system-ui;display:grid;place-items:center;min-height:90vh;margin:0 24px;text-align:center"><p>${text}</p>`);
};

const listen = (server: Server, host: string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, host, resolve);
  });
const closed = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });

/** Send the browser to Cloudflare and wait for it to come back. Null when the user stopped it. */
async function browse(verifier: string, open: (url: string) => void, scope: string): Promise<Answer | null> {
  await stop?.();
  const state = randomBytes(32).toString("base64url");
  const there = `${loginUrl}/auth?${new URLSearchParams({
    client_id: CLIENT,
    response_type: "code",
    redirect_uri: BACK,
    scope,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })}`;
  const { promise, resolve, reject } = Promise.withResolvers<Answer | null>();
  promise.catch(() => {}); // It may fail before anyone waits for it.
  const handle: Parameters<typeof createServer>[1] = (request, response) => {
    const url = new URL(request.url ?? "/", START);
    if (url.pathname === "/") return void response.writeHead(302, { location: there, "cache-control": "no-store" }).end();
    if (url.pathname !== "/callback") return page(response, 404, "There is nothing here.");
    // Not an answer to what Hewr asked, so not from this sign-in.
    if (url.searchParams.get("state") !== state) return page(response, 400, "This page is out of date. Go back to Hewr and connect again.");
    const code = url.searchParams.get("code");
    if (code) return resolve({ code, tell: (text) => page(response, 200, text) });
    page(response, 200, "Hewr was not connected. You can close this page.");
    const error = `${url.searchParams.get("error")}: ${url.searchParams.get("error_description")}`;
    reject(error.startsWith("access_denied") ? new Problem("Cloudflare wasn’t connected, because Hewr wasn’t allowed in.", error) : explain(error, "Cloudflare couldn’t connect Hewr."));
  };
  // "localhost" is one or the other, depending on the browser.
  const servers = [createServer(handle), createServer(handle)] as const;
  const late = setTimeout(() => reject(new Problem("Cloudflare’s page wasn’t finished in time. Connect again when you’re ready.")), PATIENCE);
  const mine = async () => {
    resolve(null);
    clearTimeout(late);
    if (stop === mine) stop = null;
    await Promise.all(servers.map(closed));
  };
  stop = mine;
  try {
    await listen(servers[0], "127.0.0.1");
    await listen(servers[1], "::1").catch((error) => {
      if (error.code === "EADDRINUSE") throw error;
    });
    open(START);
    return await promise;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    throw new Problem("Another program is in the way of signing in. Close other tools that sign in to Cloudflare, or connect with a key instead.", String(error));
  } finally {
    void mine(); // Takes no more visitors. The one still waiting for an answer gets it.
  }
}

/** False when the user stopped it. `open` shows an address in the browser. */
export const signIn = Effect.fnUntraced(function* (open: (url: string) => void, also?: "domains" | "pages") {
  const had = connection(); // What was allowed before is asked for again, or it would be lost.
  const extra = [...(also === "domains" || had?.domains ? [FOR_DOMAINS] : []), ...(also === "pages" || had?.pages ? [FOR_PAGES] : [])];
  const verifier = randomBytes(32).toString("base64url");
  const attempt = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (error) => (error instanceof Problem ? error : explain(String(error), "Cloudflare couldn’t connect Hewr.")) });
  const answer = yield* attempt(() => browse(verifier, open, [SCOPE, ...extra].join(" ")));
  if (!answer) return false;
  const allowed = yield* attempt(() => tokens({ grant_type: "authorization_code", code: answer.code, redirect_uri: BACK, code_verifier: verifier })).pipe(
    Effect.flatMap(({ token, scope, ...renewal }) => {
      // Extras can be unticked on Cloudflare's page.
      const given = (wanted: string) => extra.includes(wanted) && (!scope || wanted.split(" ").every((one) => scope.split(" ").includes(one)));
      const allowed = { ...(given(FOR_DOMAINS) ? { domains: true } : {}), ...(given(FOR_PAGES) ? { pages: true } : {}) };
      return Effect.as(connect(token, { ...renewal, ...allowed }), allowed);
    }),
    Effect.tap(() => Effect.sync(() => answer.tell("Hewr is connected. You can close this page and go back to Hewr."))),
    Effect.onError(() => Effect.sync(() => answer.tell("Hewr was not connected. Go back to Hewr to see why."))),
  );
  if (also && !(also in allowed)) return yield* new Problem("Cloudflare is connected, but without the permission this needs. Try again, and leave everything ticked on Cloudflare’s page.");
  return true;
});
