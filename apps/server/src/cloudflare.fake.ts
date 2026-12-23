import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A pretend Cloudflare for tests, and for trying the parts screen by hand:
 *   node apps/server/src/cloudflare.fake.ts, then HEWR_CLOUDFLARE_URL=http://127.0.0.1:4799 pnpm dev:web
 * Looser than the real one on purpose: it allows two things with the same name, so making duplicates is caught.
 */
export type FakeThing = Record<string, unknown> & { name: string };
export const ACCOUNT = "0123456789abcdef0123456789abcdef";

export async function fakeCloudflare(port = 0) {
  const stamp = "2026-01-01T00:00:00Z";
  const things = { database: new Map<string, FakeThing>(), queues: new Map<string, FakeThing>(), buckets: new Map<string, FakeThing>() };
  const fake = {
    url: "",
    things,
    account: ACCOUNT,
    requests: [] as string[],
    /** Called after something is made but before the answer is sent: where a crash hurts most. */
    onCreated: null as (() => Promise<void> | void) | null,
    /** Answer every request with this error instead. */
    failWith: null as { status: number; code: number; message: string } | null,
    /** Names left out of lists although they exist, as if an answer came back incomplete. */
    hidden: new Set<string>(),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: object) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const ok = (result: unknown) => answer(200, { success: true, errors: [], messages: [], result });
    const fail = (status: number, code: number, message: string) => answer(status, { success: false, errors: [{ code, message }], messages: [], result: null });
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const url = new URL(request.url!, "http://x");
    fake.requests.push(`${request.method} ${url.pathname}`);
    if (fake.failWith) return fail(fake.failWith.status, fake.failWith.code, fake.failWith.message);
    if (url.pathname === "/accounts") return ok([{ id: fake.account, name: "My shop" }]);
    const match = /^\/accounts\/([^/]+)\/(?:d1\/(database)|(queues)|r2\/(buckets))(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match || match[1] !== fake.account) return fail(404, 7003, "No route");
    const kind = (match[2] ?? match[3] ?? match[4]) as keyof typeof things;
    const all = things[kind];
    const id = match[5];
    if (request.method === "POST" && !id) {
      const body = JSON.parse(raw);
      const made =
        kind === "database"
          ? { name: body.name, uuid: randomUUID(), created_at: stamp, version: "production", num_tables: 0, file_size: 0 }
          : kind === "queues"
            ? {
                name: body.queue_name, queue_name: body.queue_name, queue_id: randomUUID().replaceAll("-", ""), created_on: stamp, modified_on: stamp,
                producers: [], consumers: [], producers_total_count: 0, consumers_total_count: 0,
                settings: { delivery_delay: 0, message_retention_period: 86_400, delivery_paused: false },
              }
            : { name: body.name, creation_date: stamp, location: "APAC", storage_class: "Standard", jurisdiction: "default" };
      all.set(String("uuid" in made ? made.uuid : "queue_id" in made ? made.queue_id : made.name), made);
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
