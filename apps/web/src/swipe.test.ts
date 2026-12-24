import assert from "node:assert/strict";
import { test } from "node:test";
import { still, swipe } from "./swipe.ts";

const fingers = [2, 6, 12, 20, 26, 28, 24];
const glide = Array.from({ length: 45 }, (_, i) => 23 * 0.93 ** i);
/** Plays movements 16 ms apart, or [movement, wait], and returns the turns that came out. */
const play = (moves: (number | [number, number])[]) => {
  let state = still;
  let time = 0;
  const turns: number[] = [];
  for (const move of moves) {
    const [dx, wait] = Array.isArray(move) ? move : [move, 16];
    time += wait;
    const step = swipe(state, dx, time);
    state = step.state;
    if (step.turn) turns.push(step.turn);
  }
  return turns;
};
const back = (moves: number[]) => moves.map((dx) => -dx);

test("one flick turns one page, however long it glides", () => {
  assert.deepEqual(play([...fingers, ...glide]), [1]);
  assert.deepEqual(play(back([...fingers, ...glide])), [-1]);
});
test("a small push turns nothing, and is forgotten after a pause", () => {
  assert.deepEqual(play([4, 8, 10, 6]), []);
  assert.deepEqual(play([4, 8, 10, 6, [4, 500], 8, 10, 6]), []);
});
test("a second flick counts while the first still glides", () => {
  assert.deepEqual(play([...fingers, ...glide.slice(0, 14), ...fingers, ...glide]), [1, 1]);
  assert.deepEqual(play([...fingers, ...glide.slice(0, 14), ...back(fingers), ...back(glide)]), [1, -1]);
});
test("movements that arrive together, because the window was busy, are not a second flick", () => {
  const late = glide.slice(4, 9).reduce((a, b) => a + b);
  assert.deepEqual(play([...fingers, ...glide.slice(0, 4), [late, 80], ...glide.slice(9)]), [1]);
});
test("one long slow drag still turns one page", () => {
  assert.deepEqual(play(Array.from({ length: 60 }, (_, i) => 5 + 2 * Math.sin(i))), [1]);
});
test("uneven sizes and times are not a second flick", () => {
  let seed = 1;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let round = 0; round < 500; round++) {
    const uneven = [...fingers, ...glide].map((dx): [number, number] => [dx * (0.6 + 0.8 * random()), 8 + 16 * random()]);
    assert.deepEqual(play(uneven), [1], `round ${round}`);
  }
});
