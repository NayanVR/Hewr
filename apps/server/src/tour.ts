import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Which screens the AI wants to see of what it made, and with what in them. Only it knows its way around the app, so it leaves this file in the app's
 * folder, like a question for the person (`asks.ts`), and Hewr takes it away. Without one there is a picture of the first screen.
 */
export const TOUR_FILE = "hewr-look.json";

export type Screen = { name: string; /** An address in the app. */ at: string; /** What to press there, in turn, by the words on it. */ press: string[] };
export type Call = { method: string; path: string; body: unknown };
export type Tour = { screens: Screen[]; calls: Call[]; /** For `useSaved`: what this device already has. */ saved: Record<string, unknown> };

const FIRST: Screen = { name: "First screen", at: "/", press: [] };
const MOST = 4;

/** Somewhere in the app itself. "//elsewhere.com" begins with a slash too. */
function within(value: unknown, start: string) {
  if (typeof value !== "string") return null;
  try {
    const { origin, pathname, search, hash } = new URL(value.startsWith("#") ? `/${value}` : value, "http://app.invalid");
    return origin === "http://app.invalid" && pathname.startsWith(start) ? pathname + search + hash : null;
  } catch {
    return null;
  }
}
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const words = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 80) : "");

/** Makes the most of what the AI wrote: what can't be used is left out. */
export function toTour(raw: unknown): Tour {
  const { screens, examples, saved } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const found = list(screens).flatMap((one): Screen[] => {
    if (!one || typeof one !== "object") return [];
    const at = within(one.at ?? "/", "/");
    return at ? [{ name: words(one.name) || "A screen", at, press: list(one.press).map(words).filter(Boolean).slice(0, 5) }] : [];
  });
  return {
    screens: found.length ? found.slice(0, MOST) : [FIRST],
    calls: list(examples).slice(0, 30).flatMap((one): Call[] => {
      const [, method = "", address] = /^(POST|PUT|PATCH) (\S+)$/.exec(typeof one?.call === "string" ? one.call : "") ?? [];
      const path = within(address, "/api/");
      return path ? [{ method, path, body: one.body ?? {} }] : [];
    }),
    saved: saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {},
  };
}

/** Null when the AI didn't leave one. The file is gone afterwards, whatever was in it. */
export function takeTour(cwd: string): Tour | null {
  const file = join(cwd, TOUR_FILE);
  try {
    return statSync(file).size > 100_000 ? null : toTour(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  } finally {
    rmSync(file, { force: true, recursive: true });
  }
}
