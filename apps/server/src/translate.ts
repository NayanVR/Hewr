import { basename, extname, relative } from "node:path";
import type { ProblemCode, StepAction } from "@hewr/contracts";

/** What a run looks like to the rest of the server, whichever AI tool did it. */
export type AgentEvent =
  | { t: "session"; id: string }
  | { t: "text-start"; key: string }
  | { t: "text"; key: string; delta: string }
  | { t: "text-end"; key: string }
  | { t: "step"; key: string; action: StepAction; label: string; detail: string | null }
  | { t: "step-end"; key: string; ok: boolean; output: string }
  | { t: "end"; problem: { code: ProblemCode; text: string; resetsAt?: number | undefined; /** The tool no longer knows this conversation. */ lost?: true } | null };

const NAMES: Record<string, string> = {
  "App.tsx": "main screen",
  "main.tsx": "app startup",
  "index.css": "colours and styles",
  "index.html": "page title",
  "package.json": "app settings",
  "CLAUDE.md": "project notes",
  "AGENTS.md": "project notes",
  "hewr-ask.json": "questions for you",
  "hewr-look.json": "list of screens to look at",
};

/** `src/components/OrderList.tsx` reads as "order list": the user never sees a path. */
export function friendlyName(path: string): string {
  const file = basename(path);
  if (NAMES[file]) return NAMES[file];
  const words = file
    .slice(0, file.length - extname(file).length)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_.]+/g, " ")
    .trim()
    .toLowerCase();
  return words || "a file";
}

export function describe(tool: string, input: Record<string, unknown>, cwd: string) {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const path = str("file_path");
  const detail = path ? relative(cwd, path).replaceAll("\\", "/") : str("command") || str("pattern") || str("query") || str("url") || null;
  const step = (action: StepAction, label: string) => ({ action, label, detail });
  switch (tool) {
    case "Write":
      return step("create", path ? `Writing the ${friendlyName(path)}` : "Writing something new");
    case "Edit":
      return step("change", path ? `Changing the ${friendlyName(path)}` : "Making a change");
    case "Read":
      if (/\.(jpe?g|png|webp|gif)$/i.test(path)) return step("read", "Looking at a picture");
      return step("read", path ? `Reading the ${friendlyName(path)}` : "Reading your app");
    case "Glob":
    case "Grep":
      return step("search", "Looking through your app");
    case "WebSearch":
    case "WebFetch":
      return step("web", "Looking something up online");
    case "Bash": {
      const command = str("command");
      if (/\bpnpm (add|install|i)\b/.test(command)) return step("install", "Adding a building block");
      if (/\b(check|build|tsc|lint)\b/.test(command)) return step("run", "Checking that everything works");
      // Not the model's own description: those are written for programmers.
      return step("run", "Looking through your app");
    }
    default:
      return step("run", "Working");
  }
}

type Json = Record<string, any>;

/** Turns `claude --output-format stream-json` lines into agent events. Pure, so it can be tested on recordings. */
export function createTranslator(cwd: string) {
  let message = "";
  let resetsAt: number | undefined;
  let limited = false;
  let signedOut = false;
  const textBlocks = new Set<string>();

  return (line: Json): AgentEvent[] => {
    if (line.type === "rate_limit_event") {
      limited = line.rate_limit_info?.status === "rejected";
      resetsAt = line.rate_limit_info?.resetsAt ? line.rate_limit_info.resetsAt * 1000 : undefined;
      return [];
    }
    if (line.type === "result") return [{ t: "end", problem: problemOf(line) }];
    // Helpers Claude starts have their own transcripts; showing them would interleave two conversations.
    if (line.parent_tool_use_id) return [];

    if (line.type === "system" && line.subtype === "init") return [{ t: "session", id: line.session_id }];

    if (line.type === "stream_event") {
      const event = line.event as Json;
      if (event.type === "message_start") message = event.message.id;
      const key = `${message}:${event.index}`;
      if (event.type === "content_block_start") {
        const block = event.content_block as Json;
        if (block.type === "text") {
          textBlocks.add(key);
          return [{ t: "text-start", key }];
        }
        // Shown before its input has streamed in, so a long file write does not look like a hang.
        if (block.type === "tool_use") return [{ t: "step", key: block.id, ...describe(block.name, {}, cwd) }];
      }
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        return [{ t: "text", key, delta: event.delta.text }];
      }
      if (event.type === "content_block_stop" && textBlocks.delete(key)) return [{ t: "text-end", key }];
      return [];
    }

    if (line.type === "assistant") {
      if (line.error === "authentication_failed") signedOut = true;
      return (line.message.content as Json[])
        .filter((block) => block.type === "tool_use")
        .map((block) => ({ t: "step", key: block.id, ...describe(block.name, block.input ?? {}, cwd) }));
    }

    if (line.type === "user" && Array.isArray(line.message?.content)) {
      return (line.message.content as Json[])
        .filter((block) => block.type === "tool_result")
        .map((block) => ({
          t: "step-end",
          key: block.tool_use_id,
          ok: !block.is_error,
          output: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
        }));
    }
    return [];
  };

  function problemOf(result: Json): Extract<AgentEvent, { t: "end" }>["problem"] {
    if (!result.is_error && result.subtype === "success") return null;
    const text = String(result.result ?? result.errors?.[0] ?? "");
    if (text.includes("No conversation found")) return { code: "failed", text, lost: true };
    if (signedOut || /\/login|authentication|invalid api key/i.test(text)) return { code: "signed-out", text };
    if (limited || /limit reached|usage limit|hit your limit/i.test(text)) return { code: "limit", text, resetsAt };
    return { code: "failed", text };
  }
}
