import assert from "node:assert/strict";
import { test } from "node:test";
import { nameFrom } from "./name.ts";
import { type AgentEvent, createTranslator, friendlyName } from "./translate.ts";

const stream = (event: object) => ({ type: "stream_event", parent_tool_use_id: null, event });

test("a run becomes text, plain-language steps and an end", () => {
  const translate = createTranslator("/app");
  const events: AgentEvent[] = [
    { type: "system", subtype: "init", session_id: "s1" },
    stream({ type: "message_start", message: { id: "m1" } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Making it" } }),
    stream({ type: "content_block_stop", index: 0 }),
    stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Write" } }),
    stream({ type: "content_block_stop", index: 1 }),
    {
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/app/src/OrderList.tsx" } }] },
    },
    { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "result", subtype: "success", is_error: false },
  ].flatMap(translate);

  assert.deepEqual(events.map((e) => e.t), ["session", "text-start", "text", "text-end", "step", "step", "step-end", "end"]);
  assert.deepEqual(events[5], { t: "step", key: "t1", action: "create", label: "Writing the order list", detail: "src/OrderList.tsx" });
  assert.deepEqual(events.at(-1), { t: "end", problem: null });
});

test("a plan limit is reported with its reset time, not as a failure", () => {
  const translate = createTranslator("/app");
  translate({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } });
  const [end] = translate({ type: "result", subtype: "success", is_error: true, result: "limit" });
  assert.deepEqual(end, { t: "end", problem: { code: "limit", text: "limit", resetsAt: 1_800_000_000_000 } });
});

test("names never show paths", () => {
  assert.equal(friendlyName("/app/src/App.tsx"), "main screen");
  assert.equal(friendlyName("/app/src/lib/fee-reminders.ts"), "fee reminders");
  assert.equal(nameFrom("Build me a booking page for my salon"), "Booking page for my salon");
  assert.equal(nameFrom("app"), "App");
});
