import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { loadWorker, objects } from "./workers.fake.ts";

/**
 * A pretend Cloudflare for tests, and for trying the parts screen by hand:
 *   node apps/server/src/cloudflare.fake.ts, then HEWR_CLOUDFLARE_URL=http://127.0.0.1:4799 pnpm dev:web
 * Looser than the real one on purpose: it allows two things with the same name, so making duplicates is caught.
 */
export type FakeThing = Record<string, unknown> & { name: string };
export type FakeScript = { id: string; tags: string[]; modified_on: string; metadata: any; code: string | null; worker: ((path: string, init?: RequestInit) => Promise<Response>) | null; wake?: (time: number) => Promise<void>; files: Record<string, string>; public: boolean; secrets: Record<string, string>; timers: string[] };
export const ACCOUNT = "0123456789abcdef0123456789abcdef";

export async function fakeCloudflare(port = 0) {
  const stamp = "2026-01-01T00:00:00Z";
  const things = { queues: new Map<string, FakeThing>(), buckets: new Map<string, FakeThing>() };
  const scripts = new Map<string, FakeScript>();
  const files = new Map<string, { type: string; content: Buffer }>();
  /** What the Keeper holds: the real code of it, on SQLite here. */
  const kept = objects();
  let keeper: any = null;
  const consumers = new Map<string, { consumer_id: string; type: string; script_name: string }[]>();
  const fake = {
    url: "",
    things,
    /** Apps put online, and the files sent for them, by hash. */
    scripts,
    files,
    consumers,
    kept,
    /** Domains in the account, what each says about itself, and which app answers where. */
    zones: new Map<string, { id: string; name: string; status: string; name_servers: string[]; original_registrar: string | null; records: any[] }>(),
    /** What passes visits on from a subdomain whose domain is somewhere else. */
    pages: new Map<string, { name: string; subdomain: string; domains: string[]; deployment_configs: any; answer: ((request: Request, env: object) => Promise<Response>) | null }>(),
    domains: [] as { id: string; hostname: string; service: string; zone_id: string }[],
    /** What the internet says about a name, by "name TYPE". */
    dns: {} as Record<string, string[]>,
    /** Who sold a domain. */
    sold: {} as Record<string, string>,
    subdomain: null as string | null,
    /** Free accounts have five for all apps together. */
    timersLeft: 5,
    account: ACCOUNT,
    requests: [] as string[],
    /** What signing in gave last. Older ones no longer work, like at the real one. */
    signedIn: { access: "", refresh: "", challenge: "", scope: "", /** Unticked by the user on the page. */ leaveOut: "" },
    /** Called after something is made but before the answer is sent: where a crash hurts most. */
    onCreated: null as (() => Promise<void> | void) | null,
    /** Answer every request with this error instead. */
    failWith: null as { status: number; code: number; message: string } | null,
    /** Answer requests to these paths with an error. */
    refuse: null as RegExp | null,
    /** How often a link still says that nothing is there, as new ones do. */
    blinks: 0,
    /** A server that has this in its code answers with nothing but errors. */
    ill: null as string | null,
    /** Names left out of lists although they exist, as if an answer came back incomplete. */
    hidden: new Set<string>(),
    close: () => {
      server.closeAllConnections();
      server.close();
      kept.clean(); // Last: if this fails, nothing is left running that keeps the tests from ending.
    },
  };
  /** Starts the code that was sent, with what it asked to be given. Secrets are read when they are used, because they change in between. */
  async function start(id: string, metadata: any, modules: Record<string, string>, secrets: Record<string, string>) {
    const env: Record<string, unknown> = {};
    let had: string[] = [];
    const now = () => {
      const has = scripts.get(id)?.secrets ?? secrets;
      for (const name of had) if (!(name in has)) delete env[name];
      had = Object.keys(has);
      Object.assign(env, has);
    };
    now();
    for (const binding of metadata.bindings ?? []) {
      if (binding.type === "json") env[binding.name] = binding.json;
      if (binding.type === "queue") env[binding.name] = { send: async () => {} };
      if (binding.type === "durable_object_namespace") env[binding.name] = kept;
      if (binding.type === "service") env[binding.name] = new keeper[binding.entrypoint]({ props: binding.props }, keeper.env);
    }
    const module = await loadWorker(modules, metadata.main_module, env);
    if (module.Keeper) {
      keeper = { App: module.App, env };
      kept.replace(module.Keeper, env);
    }
    return {
      worker: async (path: string, init?: RequestInit) => {
        now();
        return module.default.fetch(new Request(`https://${id}.test${path}`, init), env, { waitUntil() {} }) as Promise<Response>;
      },
      /** As its timer does. */
      wake: async (time: number) => module.default.scheduled({ cron: "*/15 * * * *", scheduledTime: time }, env, {}),
    };
  }
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: object) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const ok = (result: unknown) => answer(200, { success: true, errors: [], messages: [], result });
    const fail = (status: number, code: number, message: string) => answer(status, { success: false, errors: [{ code, message }], messages: [], result: null });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const form = () => new Response(Buffer.concat(chunks), { headers: { "content-type": request.headers["content-type"]! } }).formData();
    const url = new URL(request.url!, "http://x");
    fake.requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/oauth2/auth") {
      const { redirect_uri = "", state = "", code_challenge = "", scope = "" } = Object.fromEntries(url.searchParams);
      Object.assign(fake.signedIn, { challenge: code_challenge, scope });
      return void response.writeHead(302, { location: `${redirect_uri}?${new URLSearchParams({ code: "a-code", state })}` }).end();
    }
    if (url.pathname === "/oauth2/token") {
      const sent = new URLSearchParams(raw);
      const allowed =
        sent.get("grant_type") === "refresh_token"
          ? sent.get("refresh_token") === fake.signedIn.refresh
          : sent.get("code") === "a-code" && createHash("sha256").update(sent.get("code_verifier") ?? "").digest("base64url") === fake.signedIn.challenge;
      if (!allowed) return answer(400, { error: "invalid_grant", error_description: "The grant is invalid, expired or revoked." });
      Object.assign(fake.signedIn, { access: `signed.in-${randomUUID()}.${randomUUID()}`, refresh: `again.${randomUUID()}` });
      return answer(200, { access_token: fake.signedIn.access, refresh_token: fake.signedIn.refresh, expires_in: 3600, scope: fake.signedIn.scope.split(" ").filter((one) => one !== fake.signedIn.leaveOut).join(" "), token_type: "bearer" });
    }
    if (url.pathname === "/oauth2/revoke") {
      Object.assign(fake.signedIn, { access: "", refresh: "" });
      return void response.writeHead(200).end();
    }
    const live = /^\/live\/([^/]+)(\/.*)?$/.exec(url.pathname + url.search);
    if (live) {
      const pages = [...fake.pages.values()].find(({ domains }) => domains.includes(live[1]!));
      const { service } = pages?.deployment_configs.production.services.APP ?? {};
      if (pages) {
        if (!pages.answer) return void response.writeHead(404).end();
        const APP = { fetch: async () => (scripts.has(service) ? new Response("on") : Promise.reject(new Error("no such Worker"))) };
        const given = await pages.answer(new Request(`https://${live[1]}${live[2] ?? "/"}`), { APP });
        if (!given.ok) return void response.writeHead(given.status).end(await given.text());
      }
      const script = scripts.get(service) ?? scripts.get(live[1]!) ?? scripts.get(fake.domains.find(({ hostname }) => hostname === live[1])?.service ?? "");
      const path = live[2] ?? "/";
      if (!script?.public || fake.blinks-- > 0) return void response.writeHead(404).end("<h1>There is nothing here yet</h1>");
      if (fake.ill && script.code?.includes(fake.ill)) return void response.writeHead(500).end("error code: 1101");
      const page = files.get(script.files[path] ?? script.files["/index.html"] ?? "");
      if (page && !path.startsWith("/api/")) return void response.writeHead(200, { "content-type": page.type }).end(page.content);
      if (!script.worker) return void response.writeHead(404).end();
      const given = await script
        .worker(path, { method: request.method!, headers: request.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
        .catch((error) => new Response(`error code: 1101\n${error.stack}`, { status: 500 }));
      return void response.writeHead(given.status, Object.fromEntries(given.headers)).end(Buffer.from(await given.arrayBuffer()));
    }
    if (url.pathname === "/registers") return answer(200, { services: [[["com", "in"], [`${fake.url}/register/`]]] });
    if (url.pathname.startsWith("/register/")) {
      const company = fake.sold[url.pathname.split("/")[3]!];
      return company ? answer(200, { entities: [{ roles: ["abuse"] }, { roles: ["registrar"], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", company]]] }] }) : answer(404, {});
    }
    if (url.pathname === "/dns-query") {
      const { name = "", type = "" } = Object.fromEntries(url.searchParams);
      const number = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, DS: 43 } as Record<string, number>;
      const found = ["CNAME", type].flatMap((kind) => (fake.dns[`${name} ${kind}`] ?? []).map((data) => ({ name, type: number[kind], data })));
      return answer(200, { Status: 0, Answer: found });
    }
    const bearer = request.headers.authorization?.slice(7) ?? "";
    if (bearer.startsWith("signed.in-") && bearer !== fake.signedIn.access) return fail(401, 10000, "Authentication error");
    if (fake.failWith) return fail(fake.failWith.status, fake.failWith.code, fake.failWith.message);
    if (fake.refuse?.test(url.pathname)) return fail(500, 1, "gone");
    if (url.pathname === "/accounts") return ok([{ id: fake.account, name: "My shop" }]);
    if (url.pathname === "/zones") {
      if (request.method !== "POST") return ok([...fake.zones.values()].map(({ records: _, ...zone }) => zone));
      const { name } = JSON.parse(raw);
      const zone = { id: randomUUID().replaceAll("-", ""), name, status: "pending", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], original_registrar: null, records: [] };
      fake.zones.set(zone.id, zone);
      return ok(zone);
    }
    const record = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(url.pathname);
    if (record) {
      const zone = fake.zones.get(record[1]!);
      if (!zone) return fail(404, 7003, "No route");
      // Like the real one, its search finds some, and sends visitors through Cloudflare.
      if (record[2] === "scan") {
        for (const content of fake.dns[`${zone.name} A`] ?? []) zone.records.push({ id: randomUUID(), type: "A", name: zone.name, content, proxied: true });
        return ok({ recs_added: zone.records.length });
      }
      if (request.method === "POST") {
        const sent = JSON.parse(raw);
        if (zone.records.some((one) => one.name === sent.name && (one.type === "CNAME" || sent.type === "CNAME"))) return fail(400, 81053, "A record with that host already exists.");
        zone.records.push({ id: randomUUID(), ...sent });
      }
      if (request.method === "PATCH") Object.assign(zone.records.find(({ id }) => id === record[2]), JSON.parse(raw));
      if (request.method === "DELETE") zone.records = zone.records.filter(({ id }) => id !== record[2]);
      return ok(record[2] || request.method === "POST" ? {} : zone.records);
    }
    const path = url.pathname.replace(`/accounts/${fake.account}`, "");
    if (path === "/workers/domains") {
      if (request.method !== "PUT") return ok(fake.domains);
      const { hostname, service, zone_id } = JSON.parse(raw);
      const zone = fake.zones.get(zone_id);
      if (zone?.status !== "active") return fail(400, 100117, "The zone is not active.");
      if (zone.records.some(({ name, type }) => name === hostname && /^(A|AAAA|CNAME)$/.test(type))) return fail(409, 100117, "Hostname already has externally managed DNS records");
      if (fake.domains.some((one) => one.hostname === hostname)) return fail(409, 100116, "Hostname is already in use.");
      fake.domains.push({ id: randomUUID(), hostname, service, zone_id });
      return ok(fake.domains.at(-1));
    }
    if (path.startsWith("/workers/domains/")) {
      fake.domains = fake.domains.filter(({ id }) => id !== path.split("/")[3]);
      return ok(null);
    }
    const pages = /^\/pages\/projects(?:\/([^/]+)(?:\/(domains|deployments)(?:\/([^/]+))?)?)?$/.exec(path);
    if (pages) {
      const [, name, what, host] = pages;
      if (!name) {
        const sent = JSON.parse(raw);
        if (fake.pages.has(sent.name)) return fail(409, 8000002, "A project with this name already exists.");
        fake.pages.set(sent.name, { ...sent, subdomain: `${sent.name}.pages.dev`, domains: [`${sent.name}.pages.dev`], answer: null });
        return ok(fake.pages.get(sent.name));
      }
      const project = fake.pages.get(name);
      if (!project) return fail(404, 8000007, "Project not found.");
      if (what === "deployments") {
        const bundle = Buffer.from(await ((await form()).get("_worker.bundle") as File).arrayBuffer());
        const boundary = bundle.subarray(2, bundle.indexOf("\r\n")).toString();
        const code = await new Response(bundle, { headers: { "content-type": `multipart/form-data; boundary=${boundary}` } }).formData();
        const { main_module } = JSON.parse(code.get("metadata") as string);
        project.answer = (await loadWorker({ [main_module]: await (code.get(main_module) as File).text() }, main_module, {})).default.fetch;
        return ok({ latest_stage: { name: "deploy", status: "success" } });
      }
      if (what === "domains") {
        if (request.method === "POST") {
          const { name: wanted } = JSON.parse(raw);
          if ([...fake.pages.values()].some(({ domains }) => domains.includes(wanted))) return fail(409, 8000018, "You have already added this custom domain.");
          project.domains.push(wanted);
        }
        if (request.method === "DELETE") project.domains = project.domains.filter((one) => one !== host);
        return ok({ name: host, status: fake.dns[`${host} CNAME`]?.includes(`${project.subdomain}.`) ? "active" : "pending" });
      }
      if (request.method === "PATCH") Object.assign(project, JSON.parse(raw));
      if (request.method === "DELETE") {
        if (project.domains.length > 1) return fail(400, 8000028, "Remove its custom domains first.");
        fake.pages.delete(name);
      }
      return ok(project);
    }
    if (path === "/workers/scripts") return ok([...scripts.values()].map(({ id, tags, modified_on }) => ({ id, tags, modified_on })));
    if (path === "/workers/subdomain") {
      if (request.method === "PUT") fake.subdomain = JSON.parse(raw).subdomain;
      return fake.subdomain ? ok({ subdomain: fake.subdomain }) : fail(404, 10007, "This account does not have a workers.dev subdomain");
    }
    if (path === "/workers/assets/upload") {
      const session = JSON.parse(Buffer.from(request.headers.authorization!.slice(7), "base64").toString()) as { manifest: object };
      for (const [hash, file] of await form()) {
        files.set(hash, { type: (file as File).type, content: Buffer.from(await (file as File).text(), "base64") });
      }
      return ok({ jwt: Buffer.from(JSON.stringify({ ...session, done: true })).toString("base64") });
    }
    const script = /^\/workers\/scripts\/([^/]+)(\/.+)?$/.exec(path);
    if (script) {
      const [, id = "", rest] = script;
      if (rest === "/assets-upload-session") {
        const { manifest } = JSON.parse(raw) as { manifest: Record<string, { hash: string }> };
        const missing = [...new Set(Object.values(manifest).map(({ hash }) => hash))].filter((hash) => !files.has(hash));
        const jwt = Buffer.from(JSON.stringify({ manifest, done: missing.length === 0 })).toString("base64");
        return ok({ jwt, buckets: missing.length ? [missing] : [] });
      }
      if (rest === "/schedules") {
        const timers = (JSON.parse(raw) as { cron: string }[]).map(({ cron }) => cron);
        if (!scripts.has(id)) return fail(404, 10007, "This Worker does not exist on your account.");
        if (timers.length > fake.timersLeft) return fail(403, 10072, "You have exceeded the limit of 5 cron triggers.");
        scripts.get(id)!.timers = timers;
        return ok({ schedules: timers.map((cron) => ({ cron })) });
      }
      if (rest?.startsWith("/secrets")) {
        const secrets = scripts.get(id)?.secrets;
        if (!secrets) return fail(404, 10007, "This Worker does not exist on your account.");
        if (request.method === "PUT") secrets[JSON.parse(raw).name] = JSON.parse(raw).text;
        if (request.method === "DELETE") delete secrets[rest.split("/")[2]!];
        return ok(request.method === "GET" ? Object.keys(secrets).map((name) => ({ name, type: "secret_text" })) : null);
      }
      if (request.method === "PUT") {
        const sent = await form();
        const metadata = JSON.parse(await (sent.get("metadata") as File).text());
        const { manifest, done } = metadata.assets ? JSON.parse(Buffer.from(metadata.assets.jwt, "base64").toString()) : { manifest: {}, done: true };
        if (!done) return fail(400, 10000, "Files are missing");
        const code = metadata.main_module ? await (sent.get(metadata.main_module) as File).text() : null;
        const modules: Record<string, string> = {};
        for (const [name, file] of sent) if (name !== "metadata") modules[name] = await (file as File).text();
        const secrets = { ...(metadata.keep_bindings?.includes("secret_text") ? scripts.get(id)?.secrets : {}) };
        for (const { type, name, text } of metadata.bindings ?? []) if (type === "secret_text") secrets[name] = text;
        const running = code === null ? { worker: null } : await start(id, metadata, modules, secrets);
        const paths = Object.fromEntries(Object.entries<{ hash: string }>(manifest).map(([file, { hash }]) => [file, hash]));
        scripts.set(id, { id, tags: metadata.tags, modified_on: stamp, metadata, code, ...running, files: paths, public: scripts.get(id)?.public ?? false, secrets, timers: scripts.get(id)?.timers ?? [] });
        return ok({ id, handlers: code ? ["fetch", ...(/\bqueue\(/.test(code) ? ["queue"] : [])] : [] });
      }
      if (!scripts.has(id)) return fail(404, 10007, "This Worker does not exist on your account.");
      if (rest === "/subdomain") scripts.get(id)!.public = JSON.parse(raw).enabled;
      else if (request.method === "DELETE") {
        const bound = [...fake.pages.values()].some(({ deployment_configs }) => deployment_configs.production.services.APP.service === id);
        if (bound && url.searchParams.get("force") !== "true") return fail(400, 10064, "This Worker is still referenced by service bindings.");
        scripts.delete(id);
      }
      return ok(null);
    }
    const queue = /^\/queues\/([^/]+)\/consumers(?:\/(.+))?$/.exec(path);
    if (queue) {
      const list = consumers.get(queue[1]!) ?? [];
      if (request.method === "POST") list.push({ consumer_id: randomUUID(), ...JSON.parse(raw) });
      consumers.set(queue[1]!, request.method === "DELETE" ? list.filter((c) => c.consumer_id !== queue[2]) : list);
      return ok(consumers.get(queue[1]!));
    }
    const match = /^\/accounts\/([^/]+)\/(?:(queues)|r2\/(buckets))(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match || match[1] !== fake.account) return fail(404, 7003, "No route");
    const kind = (match[2] ?? match[3]) as keyof typeof things;
    const all = things[kind];
    const id = match[4];
    if (request.method === "POST" && !id) {
      const body = JSON.parse(raw);
      const made =
        kind === "queues"
            ? {
                name: body.queue_name, queue_name: body.queue_name, queue_id: randomUUID().replaceAll("-", ""), created_on: stamp, modified_on: stamp,
                producers: [], consumers: [], producers_total_count: 0, consumers_total_count: 0,
                settings: { delivery_delay: 0, message_retention_period: 86_400, delivery_paused: false },
              }
            : { name: body.name, creation_date: stamp, location: "APAC", storage_class: "Standard", jurisdiction: "default" };
      all.set(String("queue_id" in made ? made.queue_id : made.name), made);
      await fake.onCreated?.();
      return ok(made);
    }
    if (!id) {
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("per_page") ?? 20);
      const list = [...all.values()].filter((t) => !fake.hidden.has(t.name));
      return ok(kind === "buckets" ? { buckets: list } : list.slice((page - 1) * size, page * size));
    }
    if (!all.has(id)) return fail(404, 7404, "Not found");
    if (request.method === "DELETE") {
      all.delete(id);
      return ok({});
    }
    return ok(all.get(id));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

if (import.meta.main) console.log(`Pretend Cloudflare on ${(await fakeCloudflare(4799)).url}. Any key of 20 letters works.`);
