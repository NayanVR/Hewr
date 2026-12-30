import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Service } from "@hewr/contracts";
import { Effect } from "effect";
import { KNOWN, servicesOf } from "../runtime/known.mjs";
import { standIn } from "../runtime/standin.mjs";
import * as cloudflare from "./cloudflare.ts";
import { dataDir } from "./env.ts";
import * as keeper from "./keeper.ts";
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
  prices: string;
  before: string[];
  /** In plain words, what the app wanted to send. */
  shown: (body: any) => { to: string; text: string };
  steps: Service["steps"];
  keys: Service["keys"];
  /** Asks the service itself whether these work. Gives back whose account it is. */
  check: (values: Values, where: Place["where"]) => Effect.Effect<string, Problem>;
};

/** One question to a service, to see whether keys work. */
const ask = (label: string, url: string, authorization: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { headers: { authorization }, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      return { ok: response.ok, status: response.status, body: (await response.json()) as any };
    },
    catch: (error) => new Problem(`${label} couldn’t be reached to check this, so nothing was saved. Check your internet connection and try again.`, String(error)),
  });

const razorpayUrl = process.env.HEWR_RAZORPAY_URL ?? "https://api.razorpay.com/v1";
const metaUrl = process.env.HEWR_META_URL ?? "https://graph.facebook.com/v26.0";

/** The services Hewr knows. What is said here wins over what the AI wrote. Checked with their own pages: Meta 2026-12-29 (its rate card in rupees, the same on 2027-01-01), Razorpay 2026-12-29. */
const GUIDES: { [key: string]: Guide } = {
  whatsapp: {
    label: "WhatsApp",
    cost: "Meta charges for each message that arrives. To a number in India that is about ₹0.12 for news about someone’s order, booking or bill, and about ₹0.86 for an offer, before tax. So 100 messages cost about ₹12 or ₹86. Other countries have other prices.",
    prices: "https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing",
    before: [
      "You need a phone number that isn’t on WhatsApp now, and a way to pay Meta.",
      "Meta has to approve the text of a message that you send first. That can take a day, and Meta decides which of the two prices it gets.",
      "Free instead: a button that opens WhatsApp with the message ready, and you press send.",
    ],
    shown: ({ to, text, template }) => ({
      to: String(to ?? ""),
      text: text?.body ?? [template?.name, (template?.components ?? []).flatMap((part: any) => (part.parameters ?? []).map((one: any) => one.text)).filter(Boolean).join(", ")].filter(Boolean).join(": "),
    }),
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
      const { ok, body } = yield* ask("WhatsApp", `${metaUrl}/${id}?fields=display_phone_number,verified_name`, `Bearer ${token}`);
      if (!ok || !body.display_phone_number) return yield* new Problem("WhatsApp didn’t accept these. Check that you copied both completely, and that the token belongs to this number.", body.error?.message ?? "");
      return [body.verified_name, body.display_phone_number].filter(Boolean).join(", ");
    }),
  },
  razorpay: {
    label: "Razorpay",
    cost: "Razorpay keeps 2% of most payments, plus GST: about ₹12 of ₹500. Cards from abroad and a few others cost more. Nothing to pay up front.",
    prices: "https://razorpay.com/pricing/",
    before: [
      "Razorpay checks your business and your website before you can take real payments. That can take a few days.",
      "Free instead: people pay you in person or straight to your UPI, and you tick it off in the app.",
    ],
    shown: ({ amount, description = "", customer }) => ({
      to: String(customer?.name ?? customer?.contact ?? ""),
      text: `${typeof amount === "number" ? `A request to pay ₹${amount / 100}` : "A question about a payment"}${description && `: ${description}`}`,
    }),
    steps: [
      { text: "You need a Razorpay account. Before you can take real payments it checks your business and your website, which can take a few days. Give it your app’s link.", link: "https://dashboard.razorpay.com/" },
      { text: "At the top of its dashboard, choose Test Mode to try things out, or Live Mode for real payments. Each has keys of its own." },
      { text: "Open Account & Settings, then API Keys, and choose Generate Key. Copy both at once: the secret is shown only this time." },
      { text: "Already using Razorpay somewhere else? Making a new key can stop the old one, so use the keys you have." },
    ],
    keys: [
      { name: "RAZORPAY_KEY_ID", label: "Key ID", help: "Starts with rzp_live_ or rzp_test_." },
      { name: "RAZORPAY_KEY_SECRET", label: "Key secret", help: "The other one, which Razorpay shows once." },
    ],
    check: Effect.fnUntraced(function* ({ RAZORPAY_KEY_ID: id = "", RAZORPAY_KEY_SECRET: secret = "" }, where) {
      const mode = /^rzp_(test|live)_\w{6,60}$/.exec(id)?.[1];
      if (!mode) return yield* new Problem("The Key ID starts with rzp_live_ or rzp_test_. Copy it again from Razorpay, in one piece.");
      if (where === "preview" && mode === "live") return yield* new Problem("These keys take real money. For the preview, choose Test Mode in Razorpay and use the keys you get there.");
      const { ok, status, body } = yield* ask("Razorpay", `${razorpayUrl}/payment_links?count=1`, `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`);
      if (status === 401) return yield* new Problem("Razorpay didn’t accept these. Check that you copied both completely, and that they were made together.", body.error?.description ?? "");
      if (!ok) return yield* new Problem("Razorpay knows these keys, but won’t let them ask for payments. Its dashboard says what is still needed.", body.error?.description ?? "");
      return mode === "test" ? "test keys, so nobody really pays" : "real payments";
    }),
  },
};

const describe = (key: string, wanted: Wanted): Omit<Service, "online" | "preview" | "whose" | "limit"> => {
  const guide = Object.hasOwn(GUIDES, key) ? GUIDES[key] : undefined;
  const about = wanted.for ?? "";
  if (guide) return { key, about, known: true, label: guide.label, cost: guide.cost, prices: guide.prices, before: guide.before, steps: guide.steps, keys: guide.keys };
  const keys = Object.entries(wanted.keys ?? {}).map(([name, { label, help = "" }]) => ({ name, label, help }));
  return { key, about, known: false, label: wanted.label ?? key.charAt(0).toUpperCase() + key.slice(1).replaceAll("-", " "), cost: wanted.cost ?? "", before: [], steps: [], keys };
};

/** What the AI may say about the cost of a service Hewr knows. The same words as on the card, so the two never disagree. */
export const factsOf = (key: string) => [GUIDES[key]!.cost, ...GUIDES[key]!.before, `Prices: ${GUIDES[key]!.prices}`].join(" ");

/** What the preview kept from being sent, as something to show. Written by the app, so nothing in it can be counted on. */
export const shownBy = Effect.fnUntraced(function* (path: string, { service, body }: { service: string; body: string }) {
  const wanted = (yield* readServices(path)).get(service);
  const label = wanted ? labelOf(service, wanted) : service;
  let sent: any = {};
  try {
    sent = JSON.parse(body) ?? {};
  } catch {
    sent = Object.fromEntries(new URLSearchParams(body)); // As older services take it.
  }
  const plain = (...values: unknown[]) => values.find((value) => typeof value === "string") as string | undefined;
  let said = { to: plain(sent.to, sent.To, sent.email, sent.phone, Array.isArray(sent.to) ? sent.to[0] : null) ?? "", text: plain(sent.subject, sent.text, sent.message, sent.body, sent.Body) ?? "" };
  try {
    if (Object.hasOwn(KNOWN, service)) said = GUIDES[service]!.shown(sent);
  } catch {
    // Not in the form this company takes. The label alone still says that something would have gone out.
  }
  return { label, to: String(said.to).slice(0, 100), text: String(said.text).slice(0, 500) };
});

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

/** Whose account each service online is, for those connected before there was a Keeper. Never a key. */
const whoseFile = (id: string) => join(dataDir, "parts", id, "services.json");
function readWhose(id: string): Values {
  try {
    return JSON.parse(readFileSync(whoseFile(id), "utf8")) as Values;
  } catch {
    return {};
  }
}

/* ---------- what the user sees and does ---------- */

type Target = { id: string; path: string };
/** The app online: null when it isn't, undefined when that couldn't be checked. */
type Online = { script: string; kept: boolean } | null | undefined;

export const view = Effect.fnUntraced(function* (project: Target, connection: cloudflare.Connection | null, online: Online, kept: keeper.Overview = keeper.NOTHING) {
  const wanted = yield* readServices(project.path);
  if (!wanted.size) return [];
  /** Also those connected before there was a Keeper, which are in the app itself. */
  const there = connection && online ? new Set(yield* cloudflare.secrets(connection, online.script)) : null;
  const here = readPreview(project.id);
  const whose = readWhose(project.id);
  return [...wanted].map(([key, one]): Service => {
    const service = describe(key, one);
    const held = kept.services.find((other) => other.key === key);
    return {
      ...service,
      whose: held?.whose ?? whose[key] ?? "",
      limit: held ? { perDay: held.perDay, today: held.today } : null,
      online: online === null ? "offline" : !there ? "unknown" : service.keys.every(({ name }) => there.has(name)) ? "connected" : "needed",
      preview: service.keys.every(({ name }) => Object.hasOwn(here, name)),
    };
  });
});

const find = Effect.fnUntraced(function* (project: Target, key: string) {
  const wanted = (yield* readServices(project.path)).get(key);
  if (!wanted) return yield* new Problem("Your app no longer uses this.");
  const [known] = servicesOf({ services: { [key]: wanted } });
  return { ...describe(key, wanted), known: known! };
});

/** Nothing that was typed in may show up in an error, whoever wrote it. */
const hush = (values: Values) => (problem: Problem) => {
  const clean = (text: string) => Object.values(values).reduce((all, value) => all.replaceAll(value, "•••"), text);
  return new Problem(clean(problem.message), clean(problem.detail));
};

export type Place = { where: "preview" } | { where: "online"; connection: cloudflare.Connection; online: { script: string; kept: boolean }; app: string };

/** Gives back what to note in the history. */
export const connect = Effect.fnUntraced(function* (project: Target, key: string, sent: Values, place: Place) {
  const { label, keys, known } = yield* find(project, key);
  if (!known.host) return yield* new Problem(`Your app doesn’t say yet where the keys of ${label} may go, so Hewr won’t give them to it. Ask in the chat to have that added, then try again.`, `services.${key}: no "site" in hewr.json`);
  const values = Object.fromEntries(keys.map(({ name }) => [name, sent[name]?.trim() ?? ""]));
  const empty = keys.find(({ name }) => !values[name]);
  if (empty) return yield* new Problem(`${empty.label} is empty.`);
  return yield* Effect.gen(function* () {
    const guide = Object.hasOwn(GUIDES, key) ? GUIDES[key] : undefined;
    const whose = guide ? yield* guide.check(values, place.where) : "";
    if (place.where === "preview") savePreview(project.id, { ...readPreview(project.id), ...values });
    else {
      const { connection, online, app } = place;
      if (!online.kept) return yield* new Problem("Update your app online first, then connect this.");
      const { services } = yield* keeper.talk<keeper.Overview>(connection, app, null, "overview");
      const only = (names: string[]) => Object.fromEntries(names.map((name) => [name, values[name]!]));
      const perDay = services.find((one) => one.key === key)?.perDay ?? known.perDay;
      yield* keeper.talk(connection, app, null, "give", key, { host: known.host, names: known.secret, values: only(known.secret), open: only(known.open), whose, perDay });
      // The app itself gets stand-ins. That they are there tells it that this is connected.
      for (const name of known.keys) yield* cloudflare.putSecret(connection, online.script, name, known.open.includes(name) ? values[name]! : standIn(name));
    }
    return `Connected ${label}${whose && ` (${whose})`}${place.where === "preview" ? " in the preview" : ""}`;
  }).pipe(Effect.mapError(hush(values)));
});

export const disconnect = Effect.fnUntraced(function* (project: Target, key: string, place: Place) {
  const { label, keys } = yield* find(project, key);
  const names = new Set(keys.map(({ name }) => name));
  if (place.where === "preview") savePreview(project.id, Object.fromEntries(Object.entries(readPreview(project.id)).filter(([name]) => !names.has(name))));
  else {
    const { connection, online, app } = place;
    if (online.kept) yield* keeper.talk(connection, app, null, "take", key);
    for (const name of yield* cloudflare.secrets(connection, online.script)) if (names.has(name)) yield* cloudflare.deleteSecret(connection, online.script, name);
  }
  return `Disconnected ${label}${place.where === "preview" ? " in the preview" : ""}`;
});

export const limit = Effect.fnUntraced(function* (project: Target, key: string, perDay: number, place: Place) {
  const { label } = yield* find(project, key);
  if (place.where === "online" && place.online.kept) yield* keeper.talk(place.connection, place.app, null, "limit", key, perDay);
  return `${label} may now send at most ${perDay} a day`;
});
