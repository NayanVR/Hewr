// Goes into the server of an app that does things at set times. Cloudflare wakes the app every quarter of an hour, and this
// decides what is due where the person lives: Cloudflare only knows UTC, and a free account has just five of its timers.
// It also notes in the app's own database how each time went, so that Hewr can show it.

const TABLE = "CREATE TABLE IF NOT EXISTS _hewr_runs (name TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL, said TEXT NOT NULL)";
// Cloudflare may wake an app twice for the same moment. Only the first gets a row back.
const BEGIN = `INSERT INTO _hewr_runs (name, at, state, said) VALUES (?, ?, 'running', '')
  ON CONFLICT (name) DO UPDATE SET at = excluded.at, state = 'running', said = '' WHERE at < excluded.at RETURNING name`;
const END = "UPDATE _hewr_runs SET state = ?, said = ? WHERE name = ? AND at = ?";
/** What the preview asks with, to do one thing right now. */
export const NOW = "now ";

// ponytail: a time that the clock skips or repeats when summer time starts or ends is skipped or done twice that day.
export function isDue({ at, days, date, zone }, time) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const now = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]));
  if (at === "hourly" ? now.minute !== "00" : at !== `${now.hour}:${now.minute}`) return false;
  return (!days || days.includes(now.weekday.toLowerCase())) && (!date || date === Number(now.day));
}

async function runOne(app, name, time, db, env, ctx) {
  await db.prepare(TABLE).run();
  const { results } = await db.prepare(BEGIN).bind(name, time).all();
  if (!results.length) return;
  let state = "done";
  let said = "";
  try {
    const answer = await app.scheduled({ cron: name, scheduledTime: time, noRetry() {} }, env, ctx);
    if (typeof answer === "string") said = answer;
  } catch (error) {
    state = "failed";
    said = String(error?.message ?? error);
  }
  // Shown on screen, so without anyone's keys.
  for (const value of Object.values(env)) if (typeof value === "string" && value) said = said.replaceAll(value, "•••");
  await db.prepare(END).bind(state, said.slice(0, 500), name, time).run();
}

export const withSchedules = (app, schedules, binding) => ({
  ...app,
  async scheduled({ cron, scheduledTime }, env, ctx) {
    const wanted = cron.startsWith(NOW) ? schedules.filter(({ key }) => cron === NOW + key) : schedules.filter((one) => isDue(one, scheduledTime));
    for (const { key } of wanted) await runOne(app, key, scheduledTime, env[binding], env, ctx);
  },
});
