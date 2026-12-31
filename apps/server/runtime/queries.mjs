// Finds what an app asks its databases that can't work, or that gets slow once there is much in them: `node queries.mjs <app>`. It reads the
// questions from the app's code and asks SQLite how it would answer them, in an empty database made with the app's own steps. So it needs
// nobody to try them first. A process of its own, because those steps are the AI's.
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readList, readSteps } from "./server.mjs";

const PIECE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`/g;
/** The questions in a file. `sure`: it is really asked, and not just a text that begins like one. */
// ponytail: one that is put together from pieces, with ${…} or +, is left out. Follow those with a real parser if they turn out to matter.
export function questionsIn(code) {
  const found = [];
  for (const { 0: piece, index } of code.matchAll(PIECE)) {
    if (piece.startsWith("/") || (piece.startsWith("`") && piece.includes("${"))) continue;
    const sql = piece.slice(1, -1).replace(/\\(\r?\n|[\s\S])/g, (_, one) => ({ n: "\n", t: "\t", r: "" })[one] ?? (/\n/.test(one) ? "" : one)).trim();
    if (!/^(select|with|insert|update|delete|replace)\s/i.test(sql)) continue;
    if (/^\s*\+/.test(code.slice(index + piece.length)) || /\+\s*$/.test(code.slice(0, index))) continue;
    found.push({ sql, sure: /\.prepare\(\s*$/.test(code.slice(0, index)) });
  }
  return found;
}

/** Why a question reads a whole table to find a few rows, or null. Lists of everything are left alone: most are of something small. */
function slowness(db, sql) {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => detail);
  const joined = plan.find((line) => /USING AUTOMATIC/.test(line));
  if (joined) return "has no index for how it puts two tables together";
  const own = new Set([...sql.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+"?(\w+)"?\s*(?:\([^)]*\))?\s+as\s+(?:(?:not\s+)?materialized\s+)?\(/gi)].map(([, name]) => name));
  const whole = plan.some((line) => {
    const [, name] = /^SCAN (\S+)/.exec(line) ?? [];
    return name && !/VIRTUAL TABLE|CONSTANT ROW|\(subquery/.test(line) && !own.has(name);
  });
  if (!whole) return null;
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''");
  const where = /\bwhere\b([\s\S]*)/i.exec(bare)?.[1].split(/\b(?:group\s+by|order\s+by|limit|returning)\b/i)[0] ?? "";
  // Only what is compared with a value that is filled in. LIKE '%…%' reads everything whatever one does.
  if (/(?:[^!<>=]=|[<>]=?|\bin\s*\(|\bbetween)\s*(?:lower\(\s*)?\?/i.test(where)) return "has no index for what it looks for";
  if (/\blimit\b/i.test(bare) && !/\bgroup\s+by\b/i.test(bare) && plan.some((line) => line === "USE TEMP B-TREE FOR ORDER BY")) return "has no index for the order it wants, so it sorts everything to show a few";
  return null;
}

/** The server's own files, from the first one on: what lies there unused isn't asked. */
function filesFrom(first) {
  const files = new Map();
  const add = (path) => {
    if (files.has(path) || !existsSync(path)) return;
    const code = readFileSync(path, "utf8");
    files.set(path, code);
    for (const [, , name] of code.matchAll(/\b(from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) for (const end of ["", ".ts", ".js", "/index.ts"]) if (/\.[jt]s$/.test(name + end)) add(join(path, "..", name.replace(/\.js$/, end ? ".js" : ".ts") + end));
  };
  add(first);
  return files;
}

/** What is wrong, one line each. */
export function findings(root) {
  const databases = Object.entries(readList(root).needs ?? {}).filter(([, { type }]) => type === "database").map(([key]) => key);
  const folder = join(root, "server");
  if (!databases.length || !existsSync(folder)) return [];
  const all = [];
  const open = [];
  for (const key of databases) {
    const db = new DatabaseSync("", { enableDoubleQuotedStringLiterals: true });
    db.limits.attach = 0; // No step reaches another file.
    try {
      for (const { name, sql } of readSteps(root, key)) {
        try {
          db.exec(`BEGIN;${sql}\n;COMMIT`);
        } catch (error) {
          throw new Error(`server/migrations/${key}/${name}: ${error.message}`);
        }
      }
      open.push(db);
    } catch (error) {
      all.push(`Can't work: ${error.message}`);
    }
  }
  if (all.length) return all; // Then nothing else can be told.
  for (const [path, code] of filesFrom(join(folder, "index.ts"))) {
    const file = relative(folder, path).replaceAll("\\", "/");
    for (const { sql, sure } of questionsIn(code)) {
      let wrong = null;
      let slow = null;
      let works = false;
      for (const db of open) {
        try {
          slow ??= slowness(db, sql);
          works = true;
        } catch (error) {
          wrong ??= error.message;
        }
      }
      const where = `server/${file}: ${sql.replace(/\s+/g, " ").slice(0, 300)}`;
      if (works && slow) all.push(`Slow: ${slow}. ${where}`);
      if (!works && sure && !/_hewr_/.test(sql)) all.push(`Can't work: ${wrong}. ${where}`);
    }
  }
  return [...new Set(all)];
}

if (process.argv[1] === import.meta.filename) process.stdout.write(JSON.stringify(findings(process.argv[2])));
