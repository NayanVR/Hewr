import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Ask, Question } from "@hewr/contracts";

/**
 * The AI asks the person something by leaving this file in the app's folder: every AI tool can do that. Hewr takes it away before
 * the work is saved, and draws it itself. The AI chooses the words and the kind of answer, never what the screen looks like.
 */
export const ASK_FILE = "hewr-ask.json";

/** Keys and passwords never belong in a chat. "PIN code" and "token amount" are ordinary words in India, so those may pass. */
const SECRET = /\b(pass ?(words?|codes?|phrases?)|api[ -]?(keys?|tokens?)|(secret|private|access|auth)[ -]?(keys?|tokens?)|otps?|cvv|(card|upi|atm)[ -]?(numbers?|pins?))\b/i;

const line = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const lines = (value: unknown, count: number, max: number) =>
  Array.isArray(value) ? [...new Set(value.map((one) => line(one, max)).filter(Boolean))].slice(0, count) : [];

function toQuestion(raw: unknown): Question[] {
  if (typeof raw !== "object" || !raw) return [];
  const { ask: words, hint, type, options } = raw as Record<string, unknown>;
  const ask = line(words, 200);
  if (!ask || SECRET.test(ask)) return [];
  const about = { ask, hint: line(hint, 200) };
  const choices = lines(options, 8, 80);
  if (type === "one" || type === "many") return [choices.length > 1 ? { ...about, type, options: choices } : { ...about, type: "text", options: [] }];
  return [{ ...about, type: type === "long" || type === "number" || type === "date" ? type : "text", options: [] }];
}

/** Makes the most of what the AI wrote: what can't be used is left out. Null when nothing is left. */
export function toAsk(raw: unknown): Ask | null {
  if (typeof raw !== "object" || !raw) return null;
  const { title, why, steps, questions } = raw as Record<string, unknown>;
  const ask: Ask = {
    title: line(title, 100) || "A few questions",
    why: line(why, 300),
    steps: lines(steps, 8, 300),
    questions: (Array.isArray(questions) ? questions : []).flatMap(toQuestion).slice(0, 6),
  };
  return ask.steps.length || ask.questions.length ? ask : null;
}

/** What the AI wants to know, if anything. The file is gone afterwards, whatever was in it. */
export function takeAsk(cwd: string): Ask | null {
  const file = join(cwd, ASK_FILE);
  try {
    return statSync(file).size > 50_000 ? null : toAsk(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null; // Nearly always: there is no question.
  } finally {
    rmSync(file, { force: true, recursive: true });
  }
}
