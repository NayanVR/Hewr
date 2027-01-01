import assert from "node:assert/strict";
import { test } from "node:test";
import { toTour } from "./tour.ts";

test("the AI chooses what it sees of the app, and nothing outside of it", () => {
  assert.deepEqual(
    toTour({
      screens: [{ name: " Orders ", at: "/#owner", press: ["Orders", 5, "Dinner"] }, { at: "#menu" }, { name: "Elsewhere", at: "//evil.example/" }, { at: "https://evil.example" }, "nothing", null],
      examples: [{ call: "POST /api/open/orders", body: { n: 1 } }, { call: "PUT /api/menu/1" }, { call: "DELETE /api/orders/1" }, { call: "POST //evil.example/api/" }, { call: "POST /api/../secret" }, { call: 5 }, null],
      saved: { habits: ["Walk"] },
    }),
    {
      screens: [{ name: "Orders", at: "/#owner", press: ["Orders", "Dinner"] }, { name: "A screen", at: "/#menu", press: [] }],
      calls: [{ method: "POST", path: "/api/open/orders", body: { n: 1 } }, { method: "PUT", path: "/api/menu/1", body: {} }],
      saved: { habits: ["Walk"] },
    },
  );
  assert.equal(toTour({ screens: Array(9).fill({ at: "/" }) }).screens.length, 4);
  for (const nothing of [null, [], "x", { screens: [], saved: [] }]) assert.deepEqual(toTour(nothing), { screens: [{ name: "First screen", at: "/", press: [] }], calls: [], saved: {} });
});
