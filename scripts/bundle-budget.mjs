// Fails when the first screen gets heavier. Raise a limit only on purpose.
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const root = new URL("../apps/desktop/out/renderer/", import.meta.url);
const kb = (file) => gzipSync(readFileSync(new URL(file, root))).length / 1024;
const html = readFileSync(new URL("index.html", root), "utf8");
const first = [...html.matchAll(/(?:src|href)="[./]*(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
const all = readdirSync(new URL("assets/", root)).filter((f) => /\.(js|css)$/.test(f)).map((f) => `assets/${f}`);

const checks = [
  ["First screen", first, 130],
  ["Whole UI", all, 200],
];
for (const [name, files, limit] of checks) {
  const size = files.reduce((sum, file) => sum + kb(file), 0);
  console.log(`${name}: ${size.toFixed(1)} kB gzipped (limit ${limit})`);
  if (files.length === 0 || size > limit) process.exitCode = 1;
}
