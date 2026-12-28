import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Service } from "@hewr/contracts";
import { Effect } from "effect";
import * as cloudflare from "./cloudflare.ts";
import { dataDir } from "./env.ts";
import { readServices, type Wanted } from "./needs.ts";
import { Problem } from "./problem.ts";

/**
 * Other companies' services an app works with: WhatsApp, payments, email. The app only says which, and what their keys are
 * called. A key goes from the person straight into Cloudflare's own store, where it can be replaced but never read back.
 */

type Values = { readonly [name: string]: string };
type Guide = {
  label: string;
  cost: string;
  steps: Service["steps"];
  keys: Service["keys"];
  /** Asks the service itself whether these work. Gives back whose account it is. */
  check: (values: Values) => Effect.Effect<string, Problem>;
};

const metaUrl = process.env.HEWR_META_URL ?? "https://graph.facebook.com/v26.0";

/** The services Hewr knows. What is said here wins over what the AI wrote. Checked with Meta's own pages on 2026-12-28. */
const GUIDES: { [key: string]: Guide } = {
  whatsapp: {
    label: "WhatsApp",
    cost: "Meta charges for each message that arrives. How much depends on the country and the kind of message. It asks for a way to pay.",
    steps: [
      { text: "You need a WhatsApp Business account at Meta. Its own guide shows how to get one.", link: "https://developers.facebook.com/docs/whatsapp/cloud-api/get-started" },
      { text: "In Meta’s business settings, open System users and add one. Give it full control of your app and your WhatsApp account.", link: "https://business.facebook.com/latest/settings" },
      { text: "Choose Generate token and tick everything with “whatsapp_business” in its name. If it asks how long the token should last, pick the longest." },
      { text: "In WhatsApp Manager, under Account tools and Phone numbers, open your number and copy its Phone number ID." },
    ],
    keys: [
      { name: "WHATSAPP_PHONE_ID", label: "Phone number ID", help: "Only digits. This is not the phone number itself." },
      { name: "WHATSAPP_TOKEN", label: "Access token", help: "The long text Meta shows once." },
    ],
    check: Effect.fnUntraced(function* ({ WHATSAPP_PHONE_ID: id = "", WHATSAPP_TOKEN: token = "" }) {
      if (!/^\d{5,30}$/.test(id)) return yield* new Problem("The Phone number ID has only digits. You’ll find it in WhatsApp Manager, next to your number.");
      if (/\s/.test(token)) return yield* new Problem("The access token has a space in it. Copy it again, in one piece.");
      const { ok, body } = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(`${metaUrl}/${id}?fields=display_phone_number,verified_name`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
          return { ok: response.ok, body: (await response.json()) as { display_phone_number?: string; verified_name?: string; error?: { message?: string } } };
        },
        catch: (error) => new Problem("WhatsApp couldn’t be reached to check this, so nothing was saved. Check your internet connection and try again.", String(error)),
      });
      if (!ok || !body.display_phone_number) return yield* new Problem("WhatsApp didn’t accept these. Check that you copied both completely, and that the token belongs to this number.", body.error?.message ?? "");
      return [body.verified_name, body.display_phone_number].filter(Boolean).join(", ");
    }),
  },
};

const describe = (key: string, wanted: Wanted): Omit<Service, "online" | "preview"> => {
  const guide = Object.hasOwn(GUIDES, key) ? GUIDES[key] : undefined;
  const about = wanted.for ?? "";
  if (guide) return { key, about, known: true, label: guide.label, cost: guide.cost, steps: guide.steps, keys: guide.keys };
  const keys = Object.entries(wanted.keys ?? {}).map(([name, { label, help = "" }]) => ({ name, label, help }));
  return { key, about, known: false, label: wanted.label ?? key.charAt(0).toUpperCase() + key.slice(1).replaceAll("-", " "), cost: wanted.cost ?? "", steps: [], keys };
};

export const labelOf = (key: string, wanted: Wanted) => describe(key, wanted).label;

/* ---------- for the preview: on this computer only ---------- */

// ponytail: a file only this user can read, like the Cloudflare connection; move all of them to the OS keychain before a release.
export const previewKeys = (id: string) => join(dataDir, "keys", `${id}.json`);
function readPreview(id: string): Values {
  try {
    return JSON.parse(readFileSync(previewKeys(id), "utf8")) as Values;
  } catch {
    return {};
  }
}
function savePreview(id: string, values: Values) {
  mkdirSync(join(dataDir, "keys"), { recursive: true, mode: 0o700 });
  writeFileSync(previewKeys(id), JSON.stringify(values), { mode: 0o600 });
}
export const forgetPreview = (id: string) => rmSync(previewKeys(id), { force: true });

/* ---------- what the user sees and does ---------- */

type Target = { id: string; path: string };
/** The app online: null when it isn't, undefined when that couldn't be checked. */
type Online = { script: string } | null | undefined;

export const view = Effect.fnUntraced(function* (project: Target, connection: cloudflare.Connection | null, online: Online) {
  const wanted = yield* readServices(project.path);
  if (!wanted.size) return [];
  const there = connection && online ? new Set(yield* cloudflare.secrets(connection, online.script)) : null;
  const here = readPreview(project.id);
  return [...wanted].map(([key, one]): Service => {
    const service = describe(key, one);
    return {
      ...service,
      online: online === null ? "offline" : !there ? "unknown" : service.keys.every(({ name }) => there.has(name)) ? "connected" : "needed",
      preview: service.keys.every(({ name }) => Object.hasOwn(here, name)),
    };
  });
});

const find = Effect.fnUntraced(function* (project: Target, key: string) {
  const wanted = (yield* readServices(project.path)).get(key);
  if (!wanted) return yield* new Problem("Your app no longer uses this.");
  return describe(key, wanted);
});

/** Nothing that was typed in may show up in an error, whoever wrote it. */
const hush = (values: Values) => (problem: Problem) => {
  const clean = (text: string) => Object.values(values).reduce((all, value) => all.replaceAll(value, "•••"), text);
  return new Problem(clean(problem.message), clean(problem.detail));
};

export type Place = { where: "preview" } | { where: "online"; connection: cloudflare.Connection; script: string };

/** Gives back what to note in the history. */
export const connect = Effect.fnUntraced(function* (project: Target, key: string, sent: Values, place: Place) {
  const { label, keys } = yield* find(project, key);
  const values = Object.fromEntries(keys.map(({ name }) => [name, sent[name]?.trim() ?? ""]));
  const empty = keys.find(({ name }) => !values[name]);
  if (empty) return yield* new Problem(`${empty.label} is empty.`);
  return yield* Effect.gen(function* () {
    const guide = Object.hasOwn(GUIDES, key) ? GUIDES[key] : undefined;
    const whose = guide ? yield* guide.check(values) : "";
    if (place.where === "preview") savePreview(project.id, { ...readPreview(project.id), ...values });
    else for (const [name, text] of Object.entries(values)) yield* cloudflare.putSecret(place.connection, place.script, name, text);
    return `Connected ${label}${whose && ` (${whose})`}${place.where === "preview" ? " in the preview" : ""}`;
  }).pipe(Effect.mapError(hush(values)));
});

export const disconnect = Effect.fnUntraced(function* (project: Target, key: string, place: Place) {
  const { label, keys } = yield* find(project, key);
  const names = new Set(keys.map(({ name }) => name));
  if (place.where === "preview") savePreview(project.id, Object.fromEntries(Object.entries(readPreview(project.id)).filter(([name]) => !names.has(name))));
  else for (const name of yield* cloudflare.secrets(place.connection, place.script)) if (names.has(name)) yield* cloudflare.deleteSecret(place.connection, place.script, name);
  return `Disconnected ${label}${place.where === "preview" ? " in the preview" : ""}`;
});
