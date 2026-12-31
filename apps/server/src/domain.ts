import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, PartChange } from "@hewr/contracts";
import { Effect } from "effect";
import * as cloudflare from "./cloudflare.ts";
import { dataDir } from "./env.ts";
import { explain, Problem } from "./problem.ts";
import type { Target } from "./site.ts";

/**
 * An address of the user's own, bought anywhere. Cloudflare only answers for a domain it looks after, so the domain's settings are
 * copied to the user's account first, email above all, and then the user changes two lines where they bought it. Until they do,
 * nothing changes for anyone. A domain is never removed from their account: by then their email depends on it.
 *
 * Or only a subdomain: then the domain stays where it is, and one line there leads to a small piece in the user's account that passes
 * every visit on to the app (`forward` in cloudflare.ts). A note of that kind has a `line`.
 */

type Connection = cloudflare.Connection;
type Setting = cloudflare.Setting;
type Note = Omit<Address, "state"> & {
  state: Exclude<Address["state"], "resting">;
  account: string;
  zone: string;
  /** What was at this address before the app. Put back when the app leaves it. */
  replaced: Setting[];
};
const file = (project: Target) => join(dataDir, "parts", project.id, "domain.json");
const noted = (project: Target): Note | null => {
  try {
    return JSON.parse(readFileSync(file(project), "utf8")) as Note;
  } catch {
    return null;
  }
};
const save = (project: Target, note: Note) => {
  mkdirSync(join(dataDir, "parts", project.id), { recursive: true });
  writeFileSync(file(project), JSON.stringify(note));
};

/** People type "www." or leave it out as they like, so both work. ponytail: two addresses to a browser, so signing in at one isn't signing in at the other. */
/** What passes visits on, one for each app. */
const forwardOf = (project: Target) => `hewr-${project.id.replaceAll("-", "").slice(0, 12)}`;

/** Which app answers at which address, whichever way it gets there. */
export const attached = (project: Target, to: Connection) =>
  noted(project)?.line
    ? Effect.map(cloudflare.forward(to, forwardOf(project)), (one): cloudflare.Attached[] => (one?.hosts ?? []).map((hostname) => ({ id: "", hostname, service: one!.script })))
    : cloudflare.attached(to);

const hostsOf = ({ name, domain }: Pick<Note, "name" | "domain">) => (name === domain ? [name, `www.${name}`] : [name]);

/** What the user sees of it. `attached`: what Cloudflare says, or null when it couldn't be asked. */
export function view(project: Target, script: string | null, attached: cloudflare.Attached[] | null): Address | null {
  const note = noted(project);
  const here = script ? (attached ?? []).filter(({ service }) => service === script).map(({ hostname }) => hostname) : [];
  if (!note) {
    // Set up from another computer.
    const name = here.sort((a, b) => a.length - b.length)[0];
    return name ? { name, domain: name, state: "online", servers: [], seller: null, secured: false, email: null, copied: [], arrived: true } : null;
  }
  const { account: _, zone: __, replaced: ___, ...address } = note;
  if (!script) return { ...address, state: "resting" };
  const gone = attached && (note.state === "online" || note.state === "finishing") && !here.includes(note.name);
  return gone ? { ...address, state: "lost" } : address;
}

/* ---------- reading what a domain has now ---------- */

const NUMBERS = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, DS: 43 } as const;
const TYPES = Object.fromEntries(Object.entries(NUMBERS).map(([type, number]) => [number, type]));
type Kind = keyof typeof NUMBERS;
const UNREAD = "Hewr couldn’t read all of this domain’s settings, so it changed nothing. Try again in a few minutes.";
const bare = (name: string) => name.toLowerCase().replace(/\.$/, "");

/** Everything the internet says about a name. Not knowing is a failure: a setting that is missed is someone's email that stops. */
const ask = (name: string, type: Kind): Effect.Effect<Setting[], Problem> =>
  Effect.tryPromise({
    try: async (signal) => {
      const answer = await fetch(`${cloudflare.dnsUrl}?${new URLSearchParams({ name, type })}`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      const { Status, Answer = [] } = (await answer.json()) as { Status: number; Answer?: { name: string; type: number; data: string }[] };
      if (Status !== 0 && Status !== 3) throw new Error(`${type} ${name}: status ${Status}`); // 3: there is no such name.
      return Answer.flatMap((one): Setting[] => {
        const kind = TYPES[one.type];
        if (!kind || bare(one.name) !== name) return []; // Where an alias leads is not a setting of this name.
        if (kind === "MX") {
          const [priority, server = ""] = one.data.split(" ");
          return [{ type: kind, name, content: bare(server), priority: Number(priority) }];
        }
        return [{ type: kind, name, content: kind === "TXT" ? one.data : bare(one.data) }];
      });
    },
    catch: (error) => new Problem(UNREAD, String(error)),
  }).pipe(Effect.retry({ times: 2 }));

/** Names people and email companies commonly use. Cloudflare's own search knows more of them; this is what must not depend on it. */
const PLACES = ["www", "mail", "webmail", "email", "smtp", "imap", "pop", "ftp", "cpanel", "autodiscover", "autoconfig", "lyncdiscover", "sip", "enterpriseregistration", "enterpriseenrollment", "msoid", "shop", "store", "blog", "app", "api", "admin", "m"];
const PROOFS = ["_dmarc", ...["default", "google", "selector1", "selector2", "k1", "k2", "k3", "s1", "s2", "zoho", "zmail", "mail", "dkim", "hostingermail1", "hostingermail2", "hostingermail-a", "hostingermail-b", "hostingermail-c"].map((name) => `${name}._domainkey`)];

const plain = (text: string) => text.replace(/"\s*"/g, "").replace(/^"|"$/g, "");
const same = (a: Setting, b: Setting) => a.type === b.type && bare(a.name) === bare(b.name) && (a.type === "TXT" ? plain(a.content) === plain(b.content) : bare(a.content) === bare(b.content));
const once = (all: Setting[]) => all.filter((one, index) => all.findIndex((other) => same(one, other)) === index);

const settingsOf = Effect.fnUntraced(function* (domain: string) {
  const all = (names: string[], types: Kind[]) =>
    Effect.map(Effect.forEach(names.flatMap((name) => types.map((type) => [name, type] as const)), ([name, type]) => ask(name, type), { concurrency: 10 }), (found) => once(found.flat()));
  const under = (name: string) => `${name}.${domain}`;
  const made = under(`hewr-${randomBytes(4).toString("hex")}`);
  const [top, places, proofs, any] = yield* Effect.all(
    [all([domain], ["A", "AAAA", "MX", "TXT"]), all(PLACES.map(under), ["A", "AAAA", "MX"]), all(PROOFS.map(under), ["TXT"]), all([made], ["A", "AAAA"])],
    { concurrency: "unbounded" },
  );
  // Some domains answer for every name there could be. That is one setting, not one for each name asked about.
  const own = [...places, ...proofs].filter((one) => !any.some((other) => same({ ...other, name: one.name }, one)));
  return [...top, ...own, ...any.map((one) => ({ ...one, name: under("*") }))];
});

const MAIL: [RegExp, string][] = [[/google/, "Google"], [/outlook|microsoft/, "Microsoft"], [/hostinger|titan\.email/, "Hostinger"], [/secureserver/, "GoDaddy"], [/zoho/, "Zoho"]];
const emailOf = (settings: Setting[]) => {
  const server = settings.find(({ type }) => type === "MX")?.content;
  return server ? (MAIL.find(([pattern]) => pattern.test(server))?.[1] ?? server) : null;
};
const serversOf = (domain: string) => Effect.map(ask(domain, "NS"), (all) => all.filter(({ type }) => type === "NS").map(({ content }) => content));

/* ---------- where it was bought, or its settings are ---------- */

/** Checked 2026-12-30: Hostinger and GoDaddy, with their own help pages. */
const SELLERS: { is: RegExp; seller: NonNullable<Address["seller"]> }[] = [
  {
    is: /hostinger|dns-parking\.com/i,
    seller: {
      name: "Hostinger",
      link: "https://hpanel.hostinger.com/domains",
      steps: ["Open your domains at Hostinger and choose Manage next to this one.", "Open DNS / Nameservers and choose Change nameservers.", "Choose “Change nameservers” again, instead of Hostinger’s own, and replace what is there with these two. Then save."],
    },
  },
  {
    is: /godaddy|domaincontrol\.com|wild west domains/i,
    seller: {
      name: "GoDaddy",
      link: "https://dcc.godaddy.com/control/portfolio",
      steps: ["Open your domains at GoDaddy and choose this one.", "Open DNS, then Nameservers, and choose to change them.", "Choose “I’ll use my own nameservers” and enter these two. Then save, and confirm if GoDaddy asks whether it’s you."],
    },
  },
];
const ELSEWHERE = { name: "", steps: ["Sign in where you bought the domain, and open its settings.", "Look for “Nameservers”, and choose to use your own.", "Replace what is there with these two, then save."] };
/** Where the line for a subdomain goes: wherever the domain's servers are, which isn't always where it was bought. */
const KEEPERS: { is: RegExp; name: string; link: string; steps: string[] }[] = [
  { is: /dns-parking\.com|hostinger/, name: "Hostinger", link: "https://hpanel.hostinger.com/domains", steps: ["Open your domains at Hostinger and choose Manage next to this one.", "Open DNS / Nameservers, and find where to add a new record."] },
  { is: /domaincontrol\.com/, name: "GoDaddy", link: "https://dcc.godaddy.com/control/portfolio", steps: ["Open your domains at GoDaddy and choose this one.", "Open DNS, and choose to add a new record."] },
  { is: /\.ns\.cloudflare\.com$/, name: "Cloudflare", link: "https://dash.cloudflare.com", steps: ["Open this domain at Cloudflare, then DNS and Records, and choose to add a record.", "Switch off “Proxy status” for the new record."] },
];
const keeperOf = (servers: string[]): NonNullable<Address["seller"]> => {
  const known = KEEPERS.find(({ is }) => servers.some((server) => is.test(server)));
  if (known) return { name: known.name, link: known.link, steps: known.steps };
  return { name: "", steps: [`Sign in where your domain’s settings are. That is usually where you bought it, or where your website is. Its servers are called ${servers[0]}, which may tell you.`, "Open the domain’s DNS settings, and choose to add a new record."] };
};
/** As a person would say it: "NameCheap, Inc." is NameCheap. */
const spoken = (company: string) =>
  company.replace(/^.*\bd\/b\/a\s+/i, "").split(",")[0]!.replace(/\s+(inc|llc|ltd|limited|gmbh|corp|co|s\.?a|b\.?v|pvt)\b.*$/i, "").trim().slice(0, 40);
/** `company`: who sold it, when that is known. If not, whose servers it uses is a guess: it may be bought at one and hosted at another. */
export const sellerOf = (company: string | null, servers: string[]): NonNullable<Address["seller"]> => {
  const known = SELLERS.find(({ is }) => (company ? is.test(company) : servers.some((server) => is.test(server))));
  return known?.seller ?? { ...ELSEWHERE, name: spoken(company ?? "") };
};

/** Who sold it, from the public register of domains. Null when that doesn't say: some endings, like .io, aren't in it. */
export const soldBy = (domain: string) =>
  Effect.promise(async (signal): Promise<string | null> => {
    const how = { headers: { accept: "application/rdap+json, application/json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]) };
    try {
      const { services } = (await (await fetch(cloudflare.registersUrl, how)).json()) as { services: [endings: string[], places: string[]][] };
      const ending = domain.split(".").at(-1)!;
      const place = services.find(([endings]) => endings.includes(ending))?.[1][0];
      if (!place) return null;
      const { entities } = (await (await fetch(`${place.replace(/\/$/, "")}/domain/${domain}`, how)).json()) as { entities: { roles?: string[]; vcardArray?: [string, [string, object, string, unknown][]] }[] };
      const name = entities.find(({ roles }) => roles?.includes("registrar"))?.vcardArray?.[1].find(([field]) => field === "fn")?.[3];
      return typeof name === "string" && name.trim() ? name : null;
    } catch {
      return null;
    }
  });

/* ---------- setting it up ---------- */

/** What someone typed or pasted, as a plain name. */
export function nameFrom(typed: string): string | null {
  try {
    const name = bare(new URL(`https://${typed.trim().replace(/^[a-z]+:\/\//i, "")}`).hostname);
    return name.length <= 200 && /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]+$/.test(name) && !/\.(workers\.dev|localhost|local)$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

/** The part that was bought, of a name that may have something in front: only that has servers of its own. Works for .co.in and the like without a list of them. */
const boughtPart = Effect.fnUntraced(function* (name: string) {
  const words = name.split(".");
  for (let from = 0; from < words.length - 1; from++) {
    const part = words.slice(from).join(".");
    const servers = yield* serversOf(part);
    if (servers.length) return { domain: part, servers };
  }
  return null;
});

const taken = (name: string) => new Problem(`Something else in your Cloudflare account already uses ${name}. Choose another address, like app.${name}.`);

/** Says what using this address means. Changes nothing. `script` is the app online. */
export const plan = Effect.fnUntraced(function* (project: Target, connection: Connection, typed: string, whole: boolean, script: string) {
  const asked = nameFrom(typed);
  if (!asked) return yield* new Problem("That doesn’t look like a domain. It is something like yourshop.com.", typed.slice(0, 200));
  const before = noted(project);
  if (before && before.state !== "lost") return yield* new Problem(`Your app already has ${before.name}. Stop using that one first.`);
  // Longest first: what is in the account already needs no guessing.
  const known = (connection.domains ? yield* cloudflare.zones(connection) : []).filter(({ name }) => asked === name || asked.endsWith(`.${name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  const bought = known ? { domain: known.name, servers: yield* serversOf(known.name) } : yield* boughtPart(asked);
  if (!bought) return yield* new Problem(`Hewr can’t find ${asked}. Check the spelling. If you bought it just now, try again in an hour.`);
  const { domain, servers } = bought;
  if (!whole && asked === domain) return yield* new Problem(`Put something in front of it, like app.${domain}. To use ${domain} itself, choose the whole domain.`);
  // A domain the account looks after already needs no line: Hewr can set it up by itself.
  if (!whole && known?.status !== "active") return yield* planLine(project, connection, asked, domain, servers, script);
  const name = asked === `www.${domain}` ? domain : asked;
  const hosts = hostsOf({ name, domain });
  const attached = yield* cloudflare.attached(connection);
  if (attached.some(({ hostname, service }) => hosts.includes(hostname) && service !== script)) return yield* taken(name);
  const active = known?.status === "active";
  const [settings, sold] = active
    ? [yield* cloudflare.settings(connection, known.id), null]
    : yield* Effect.all([settingsOf(domain), soldBy(domain)], { concurrency: "unbounded" });
  const seller = sellerOf(sold ?? known?.registrar ?? null, servers);
  const email = emailOf(settings);
  const there = settings.some((one) => hosts.includes(bare(one.name)) && ["A", "AAAA", "CNAME"].includes(one.type)) && !attached.some(({ hostname }) => hosts.includes(hostname));

  const changes: PartChange[] = [
    {
      id: "address",
      title: `Use ${name} for your app`,
      effect: `${hosts.length > 1 ? `With and without “www.” in front. ` : ""}The link your app has now keeps working. People who signed in there sign in once more at the new address, and what is only on their own device stays at the old one.`,
      cost: "Free. You only keep paying for the domain itself, where you bought it.",
      danger: false,
    },
  ];
  if (!active) {
    changes.push({
      id: "settings",
      title: `Let your Cloudflare account look after ${domain}`,
      effect: `The domain stays yours, where you bought it. Hewr copies the settings it finds, ${email ? `also those of your email at ${email}` : "but found no email there. If you do use email with this domain, don’t go on"}. Then you change two lines${seller.name ? ` at ${seller.name}` : ""}, and Hewr shows you which.`,
      cost: "Free.",
      danger: false,
    });
  }
  if (there) {
    changes.push({
      id: "replace",
      title: `Replace what is at ${name} now`,
      effect: `If you have a website there, people will see your app instead. To keep it, choose “Not now” and use another address, like app.${domain}.`,
      cost: "No change in cost.",
      danger: true,
    });
  }

  const carryOut = Effect.fnUntraced(function* (to: Connection) {
    if (before?.line) yield* cloudflare.removeForward(to, forwardOf(project)); // It had a subdomain before, which was lost.
    const zone = known ?? (yield* cloudflare.addZone(to, domain).pipe(
      Effect.mapError((problem) => (/\b(1049|1061|1097|1099|1105|1116|1117|1118)\b/.test(problem.detail) ? new Problem(`Cloudflare couldn’t add ${domain}. It may be too new, or be in another Cloudflare account.`, problem.detail) : problem)),
    ));
    let copied: Setting[] = [];
    if (!active) {
      if (!known) {
        // Finds more names than we ask about. What it says about them is not relied on.
        yield* Effect.ignore(cloudflare.searchSettings(to, zone.id));
        // It may send visitors and email through Cloudflare. Everything should go on exactly as it was.
        for (const one of yield* cloudflare.settings(to, zone.id)) if (one.proxied) yield* cloudflare.direct(to, zone.id, one.id!);
      }
      const have = yield* cloudflare.settings(to, zone.id);
      const clash = (one: Setting) => have.some((other) => bare(other.name) === bare(one.name) && (one.type === "CNAME" || other.type === "CNAME"));
      for (const one of settings) if (!have.some((other) => same(one, other)) && !clash(one)) yield* cloudflare.addSetting(to, zone.id, one);
      copied = yield* cloudflare.settings(to, zone.id);
      const lost = settings.find((one) => one.type === "MX" && !copied.some((other) => same(one, other)));
      if (lost) return yield* new Problem(`Hewr couldn’t copy the email settings of ${domain}, so don’t change anything where you bought it. Your email works as before. Try again.`, `MX ${lost.content}`);
    }
    const secured = !active && (yield* ask(domain, "DS")).some(({ type }) => type === "DS");
    save(project, {
      name, domain, state: "waiting", account: to.account, zone: zone.id, servers: zone.servers, seller: sellerOf(sold ?? zone.registrar, servers), secured, email,
      copied: copied.map((one) => `${bare(one.name)}  ${one.type}  ${one.content}`), arrived: false, replaced: before?.zone === zone.id ? before.replaced : [],
    });
    if (active) yield* attach(project, to, script);
  });
  return { changes, carryOut };
});

const HERE = ["A", "AAAA", "CNAME"];
/** The same for only a subdomain. The domain itself is never touched: the user adds the one line, and can take it away. */
const planLine = Effect.fnUntraced(function* (project: Target, connection: Connection, name: string, domain: string, servers: string[], script: string) {
  if (!connection.pages) return yield* new Problem("Hewr needs your permission at Cloudflare to use a subdomain.");
  const old = once((yield* Effect.forEach(["A", "AAAA", "MX", "TXT"] as const, (type) => ask(name, type), { concurrency: "unbounded" })).flat());
  if (old.some(({ type }) => !HERE.includes(type))) return yield* new Problem(`${name} is also used for something else, such as email. Choose another address, like my-app.${domain}.`);
  const keeper = keeperOf(servers);
  const at = keeper.name ? `at ${keeper.name}` : "where your domain’s settings are";
  const changes: PartChange[] = [
    {
      id: "address",
      title: `Use ${name} for your app`,
      effect: `You add one line ${at}, and Hewr shows you which. ${domain} itself, its website and its email stay exactly as they are. The link your app has now keeps working. People who signed in there sign in once more at the new address, and what is only on their own device stays at the old one.`,
      cost: "Free. Opened at this address, your app’s pictures and other files also count towards the 100,000 requests a day that a free Cloudflare account has.",
      danger: false,
    },
  ];
  if (old.length) {
    changes.push({
      id: "replace",
      title: `Replace what is at ${name} now`,
      effect: `If you have a website there, people will see your app instead, as soon as you change the line. To keep it, choose “Not now” and use another address.`,
      cost: "No change in cost.",
      danger: true,
    });
  }
  const carryOut = Effect.fnUntraced(function* (to: Connection) {
    const target = yield* cloudflare.makeForward(to, forwardOf(project), script);
    const there = yield* cloudflare.forward(to, forwardOf(project));
    if (!there?.hosts.includes(name)) {
      yield* cloudflare.addHost(to, forwardOf(project), name).pipe(Effect.mapError((problem) => (/already/i.test(problem.detail) ? taken(name) : problem)), Effect.onError(() => Effect.ignore(cloudflare.removeForward(to, forwardOf(project)))));
    }
    save(project, {
      name, domain, state: "waiting", account: to.account, zone: "", servers: [], line: { name: name.slice(0, -domain.length - 1), target }, seller: keeper, secured: false, email: null, copied: [], arrived: false, replaced: old,
    });
  });
  return { changes, carryOut };
});

/** Whether the line is there and Cloudflare is ready. */
const checkLine = Effect.fnUntraced(function* (project: Target, to: Connection, note: Note) {
  const app = forwardOf(project);
  const seen = (yield* ask(note.name, "CNAME").pipe(Effect.orElseSucceed((): Setting[] => []))).some(({ content }) => content === note.line!.target);
  // Cloudflare looks less and less often by itself.
  if (seen) yield* Effect.ignore(cloudflare.hurryHost(to, app, note.name));
  const now = yield* cloudflare.hostState(to, app, note.name);
  if (!now) return save(project, { ...note, state: "lost" });
  if (now.status === "active") {
    save(project, { ...note, state: "finishing", arrived: true });
    return yield* look(project);
  }
  save(project, { ...note, arrived: seen });
  if (seen && /^(error|blocked|deactivated)$/.test(now.status)) {
    return yield* new Problem(`Cloudflare can’t use ${note.name} yet. Check that the line is exactly as shown, then try again in a few minutes. If it goes on, stop using it and choose another address.`, `${now.status} ${now.said}`);
  }
});

/** Point the address at the app. What was there is noted before it is taken away, and put back if this fails. */
export const attach = Effect.fnUntraced(function* (project: Target, to: Connection, script: string) {
  const note = noted(project);
  if (!note || note.account !== to.account) return;
  const attached = yield* cloudflare.attached(to);
  for (const host of hostsOf(note)) {
    const now = attached.find(({ hostname }) => hostname === host);
    if (now?.service === script) continue;
    if (now) return yield* taken(host);
    const old = (yield* cloudflare.settings(to, note.zone)).filter((one) => bare(one.name) === host && ["A", "AAAA", "CNAME"].includes(one.type));
    note.replaced = once([...note.replaced, ...old]);
    save(project, note);
    yield* Effect.andThen(
      Effect.forEach(old, (one) => cloudflare.removeSetting(to, note.zone, one.id!)),
      cloudflare.attach(to, { hostname: host, service: script, zone: note.zone, domain: note.domain }),
    ).pipe(Effect.onError(() => Effect.ignore(putBack(to, note, [host]))));
  }
  save(project, { ...note, state: "finishing", arrived: true });
  yield* look(project);
});

const putBack = Effect.fnUntraced(function* (to: Connection, note: Note, hosts: string[]) {
  const have = yield* cloudflare.settings(to, note.zone);
  for (const one of note.replaced) if (hosts.includes(bare(one.name)) && !have.some((other) => same(one, other))) yield* cloudflare.addSetting(to, note.zone, one);
});

/** Whether the app answers there. Cloudflare first has to make its certificate, which takes a few minutes. */
const look = Effect.fnUntraced(function* (project: Target) {
  const note = noted(project);
  if (note?.state !== "finishing") return;
  const right = yield* Effect.promise(async (signal) => {
    try {
      const answer = await fetch(`${cloudflare.reach(`https://${note.name}`)}/api/_hewr`, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      return answer.ok && typeof JSON.parse(await answer.text()).version === "string";
    } catch {
      return false;
    }
  });
  if (right) save(project, { ...note, state: "online" });
});

/** See how far it is, and go on when it can. */
export const check = Effect.fnUntraced(function* (project: Target, to: Connection, script: string) {
  const note = noted(project);
  if (!note || note.account !== to.account) return;
  if (note.state === "finishing") return yield* look(project);
  if (note.state !== "waiting") return;
  if (note.line) return yield* checkLine(project, to, note);
  const zone = (yield* cloudflare.zones(to)).find(({ id }) => id === note.zone);
  if (!zone) return save(project, { ...note, state: "lost" }); // Cloudflare forgets a domain nobody pointed at it after 28 days.
  if (zone.status === "active") return yield* attach(project, to, script);
  const now = yield* serversOf(note.domain).pipe(Effect.orElseSucceed((): string[] => []));
  save(project, { ...note, arrived: note.servers.length > 0 && note.servers.every((server) => now.includes(bare(server))) });
});

/** The app is online again. */
export const resume = Effect.fnUntraced(function* (project: Target, to: Connection, script: string) {
  const note = noted(project);
  if (note?.line && note.account === to.account && note.state !== "lost") {
    yield* cloudflare.makeForward(to, forwardOf(project), script);
    if (note.state === "online") save(project, { ...note, state: "finishing" });
  }
  if (note?.line) return yield* check(project, to, script);
  if (noted(project)?.state === "waiting") yield* check(project, to, script);
  else if (noted(project)?.state !== "lost") yield* attach(project, to, script);
});

/** The app goes offline. The address is kept for when it comes back. A subdomain goes on leading to what passes visits on, which then says so. */
export const detach = Effect.fnUntraced(function* (to: Connection, script: string) {
  for (const { id, service } of yield* cloudflare.attached(to)) if (service === script) yield* cloudflare.detach(to, id);
});

/** The app no longer uses the address, and what was there before is back. The domain stays in the account, with its email. */
export const leave = Effect.fnUntraced(function* (project: Target, to: Connection, script: string | null) {
  const note = noted(project);
  if (note && note.account !== to.account) return yield* new Problem("This address is in a different Cloudflare account. Connect that one to change it.");
  if (note?.line) yield* cloudflare.removeForward(to, forwardOf(project));
  if (script) yield* detach(to, script);
  if (note && !note.line && note.replaced.length) yield* putBack(to, note, hostsOf(note));
  rmSync(file(project), { force: true });
  const before = note?.line ? note.replaced.map(({ type, content }) => `${type} ${content}`).join(", ") : "";
  return { name: note?.name ?? "its own address", detail: before ? `Before Hewr, it led to: ${before}` : null };
});
/** The app leaves Hewr: nothing of its address stays in the account. */
export const forget = (project: Target, to: Connection) => (noted(project)?.line && noted(project)!.account === to.account ? cloudflare.removeForward(to, forwardOf(project)) : Effect.void);
