import type { PartsProblem } from "@hewr/contracts";
import { Data } from "effect";

/** An error with something to say to the user, and the raw text for whoever helps them. */
export class Problem extends Data.TaggedError("Problem")<{ message: string; detail: string }> {
  constructor(message: string, detail = "") {
    super({ message, detail });
  }
}

const KNOWN: [RegExp, string][] = [
  // First, because the app's own error is in it, which may say anything.
  [/\b10021\b/, "This version of your app doesn’t start, so Hewr didn’t put it online. What people saved is safe. Ask in the chat to have it fixed, then try again."],
  [/state lock/i, "An earlier change is still finishing. Try again in a minute."],
  [/\b10042\b|enable R2/i, "Cloudflare needs you to switch on file storage (R2) in your account first. It asks for a card, even while it’s free."],
  [/authentication error|invalid api token|unauthorized|forbidden|\b(9109|10000|10001)\b/i, "Cloudflare didn’t let Hewr in. If it worked before, choose Disconnect and connect again."],
  [/no such host|dial tcp|fetch failed|ENOTFOUND|ECONN|timed? ?out|deadline exceeded/i, "Cloudflare couldn’t be reached. Check your internet connection and try again."],
  [/rate limit|too many requests|\b429\b/i, "Cloudflare is busy. Try again in a few minutes."],
  [/\b(limit|quota|maximum)\b/i, "Your Cloudflare plan has no room for another one."],
];

/** `fallback` is used when the raw text matches nothing we know. */
export function explain(raw: string, fallback: string): Problem {
  const known = KNOWN.find(([pattern]) => pattern.test(raw))?.[1];
  return new Problem(known ?? fallback, raw.trim().slice(-4_000));
}

export const toProblem = (error: unknown): PartsProblem =>
  error instanceof Problem
    ? { text: error.message, detail: error.detail }
    : { text: "Something went wrong inside Hewr.", detail: error instanceof Error ? error.message : String(error) };
