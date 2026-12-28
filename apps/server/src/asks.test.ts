import assert from "node:assert/strict";
import { test } from "node:test";
import { toAsk } from "./asks.ts";

test("a question becomes something Hewr can draw, whatever the AI wrote", () => {
  assert.deepEqual(toAsk({ title: " Your\nshop ", steps: ["Open it", 5, ""], questions: [
    { ask: "What is it called?" },
    { ask: "Open on Sundays?", type: "one", options: ["Yes", "No", "No"], hint: "For the front page" },
    { ask: "Which days?", type: "many", options: ["Monday"] },
    { ask: "When?", type: "calendar" },
    { type: "text" },
    "nothing",
  ] }), {
    title: "Your shop", why: "", steps: ["Open it"], questions: [
      { ask: "What is it called?", hint: "", type: "text", options: [] },
      { ask: "Open on Sundays?", hint: "For the front page", type: "one", options: ["Yes", "No"] },
      { ask: "Which days?", hint: "", type: "text", options: [] },
      { ask: "When?", hint: "", type: "text", options: [] },
    ],
  });
  assert.equal(toAsk({ title: "Nothing to ask", questions: [] }), null);
  assert.equal(toAsk([]), null);
});

test("it never asks for a password or a key", () => {
  const kept = (ask: string) => toAsk({ questions: [{ ask }] }) !== null;
  for (const ask of ["What is your WhatsApp access token?", "Your API key", "Which password do you use?", "The OTP you got", "Card number"]) assert.equal(kept(ask), false, ask);
  for (const ask of ["What is your PIN code?", "How much is the token amount?", "What are the key services you offer?"]) assert.equal(kept(ask), true, ask);
});
