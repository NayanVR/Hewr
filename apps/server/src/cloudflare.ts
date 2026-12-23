import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartKind } from "@hewr/contracts";
import { dataDir } from "./env.ts";
import { explain, Problem } from "./problem.ts";

/** The user's own Cloudflare account. Read-only here: only OpenTofu, through a checked plan, changes anything. */

export type Connection = { token: string; account: string; name: string };
/** Tests point this at a fake. */
export const apiUrl = process.env.HEWR_CLOUDFLARE_URL ?? "https://api.cloudflare.com/client/v4";

// ponytail: a file only this user can read, like the Anthropic key; move both to the OS keychain before a release.
const file = join(dataDir, "cloudflare.json");

export function connection(): Connection | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
export const disconnect = () => rmSync(file, { force: true });

type Answer = { success?: boolean; result?: any; result_info?: { cursor?: string; total_count?: number } };

async function get(token: string, path: string): Promise<Answer> {
  let raw = "";
  try {
    const response = await fetch(apiUrl + path, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    raw = await response.text();
    const answer = JSON.parse(raw) as Answer;
    if (response.ok && answer.success) return answer;
  } catch (error) {
    raw ||= `${error}`;
  }
  throw explain(raw, "Cloudflare gave an answer Hewr didn’t understand.");
}

export async function connect(token: string) {
  if (!/^[\w-]{20,200}$/.test(token)) throw new Problem("That doesn’t look like a Cloudflare key. Copy the whole key and try again.");
  const accounts = (await get(token, "/accounts")).result as { id: string; name: string }[];
  if (accounts.length !== 1) {
    throw new Problem(
      accounts.length ? "This key opens several Cloudflare accounts. Make one for a single account." : "This key doesn’t open any Cloudflare account.",
    );
  }
  const [account] = accounts;
  const found = { token, account: account!.id, name: account!.name };
  await list(found, "hewr-"); // Fails now, rather than mid-change, if a permission is missing.
  writeFileSync(file, JSON.stringify(found), { mode: 0o600 });
}

const PER_PAGE = 500;
/** Every page. A short list would make existing things look deleted, so anything odd throws instead. */
async function paged(token: string, path: string): Promise<any[]> {
  const all: any[] = [];
  for (let page = 1; ; page++) {
    const { result } = await get(token, `${path}?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(result)) throw new Problem("Cloudflare gave an answer Hewr didn’t understand.", `${path}: no list`);
    all.push(...result);
    if (result.length < PER_PAGE) return all;
  }
}

async function buckets(token: string, path: string, prefix: string): Promise<any[]> {
  const all: any[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ per_page: "1000", name_contains: prefix, ...(cursor ? { cursor } : {}) });
    let answer: Answer;
    try {
      answer = await get(token, `${path}?${query}`);
    } catch (error) {
      // File storage was never switched on, so there is none.
      if (error instanceof Problem && /\b10042\b/.test(error.detail)) return [];
      throw error;
    }
    if (!Array.isArray(answer.result?.buckets)) throw new Problem("Cloudflare gave an answer Hewr didn’t understand.", `${path}: no list`);
    all.push(...answer.result.buckets);
    cursor = answer.result_info?.cursor ?? "";
  } while (cursor);
  return all;
}

export type Found = { kind: PartKind; name: string; cloudId: string };

/** What really exists, by name. */
export async function list({ token, account }: Connection, prefix: string): Promise<Found[]> {
  const root = `/accounts/${account}`;
  const [databases, queues, files] = await Promise.all([
    paged(token, `${root}/d1/database`),
    paged(token, `${root}/queues`),
    buckets(token, `${root}/r2/buckets`, prefix),
  ]);
  const found: Found[] = [
    ...databases.map((d) => ({ kind: "database" as const, name: d.name, cloudId: d.uuid })),
    ...queues.map((q) => ({ kind: "queue" as const, name: q.queue_name, cloudId: q.queue_id })),
    ...files.map((b) => ({ kind: "files" as const, name: b.name, cloudId: b.name })),
  ];
  return found.filter((f) => typeof f.name === "string" && f.name.startsWith(prefix));
}
