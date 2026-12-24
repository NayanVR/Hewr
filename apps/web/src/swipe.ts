/**
 * Reads swipes out of a trackpad's scrolling. A trackpad keeps sending movement for up to a second after the fingers have
 * left, and never says when they did, so this decides: a swipe turns one page as soon as it has gone far enough, and what
 * follows is ignored until the movement stops, turns around, or speeds up again after fading.
 */
export type Swipe = { pull: number; time: number; turned: number; way: number; speed: number; peak: number; low: number };

export const still: Swipe = { pull: 0, time: -Infinity, turned: -Infinity, way: 0, speed: 0, peak: 0, low: Infinity };

// Set by feel, in pixels, milliseconds and pixels per millisecond.
const FAR_ENOUGH = 40;
const PAUSE = 120;
const SETTLING = 150;
const SPEED_UP = 0.4;

/** `turn` is the page to go to from here: one on (1), one back (-1), or none (0). */
export function swipe(before: Swipe, dx: number, time: number): { state: Swipe; turn: -1 | 0 | 1 } {
  const gap = time - before.time;
  // Speed, not distance: when the window is busy, several movements arrive as one.
  const now = Math.abs(dx) / Math.min(Math.max(gap, 8), PAUSE);
  const way = Math.sign(dx);
  let s = before;
  // Evened out, since movements neither come at even times nor in even sizes.
  const speed = s.speed + (now - s.speed) * 0.4;

  if (s.way !== 0) {
    const faded = s.low < s.peak / 2;
    const again = time - s.turned > SETTLING && ((way === -s.way && speed > SPEED_UP) || (faded && speed > s.low * 2 + SPEED_UP));
    if (gap <= PAUSE && !again) {
      const peak = Math.max(s.peak, speed);
      return { state: { ...s, time, speed, peak, low: speed < peak / 2 ? Math.min(s.low, speed) : s.low }, turn: 0 };
    }
    s = still;
  } else if (gap > PAUSE) s = still;

  const pull = s.pull + dx;
  if (Math.abs(pull) < FAR_ENOUGH) return { state: { ...s, pull, time, speed }, turn: 0 };
  return { state: { pull: 0, time, turned: time, way, speed, peak: speed, low: Infinity }, turn: pull > 0 ? 1 : -1 };
}
