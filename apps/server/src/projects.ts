import { randomUUID } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { About, ChatItem, Project } from "@hewr/contracts";
import { type Run, runClaude } from "./claude.ts";
import { items, type ProjectRow, projects } from "./db.ts";
import { projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import { emit, post, update } from "./hub.ts";
import { closePreview, installPackages, openPreview } from "./preview.ts";
import { nameFrom } from "./name.ts";

/** Projects with work in progress. A run holds the project: no second message, no restore. */
const busy = new Map<string, { run: Run | null; stopped: boolean }>();
export const isRunning = (id: string) => busy.has(id);

export const toPublic = ({ id, name, path, lastRequest, updatedAt }: ProjectRow): Project => ({
  id,
  name,
  path,
  lastRequest,
  updatedAt,
});

export async function create(prompt: string): Promise<ProjectRow> {
  const name = nameFrom(prompt);
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";
  let path = join(projectsDir, slug);
  for (let n = 2; existsSync(path); n++) path = join(projectsDir, `${slug}-${n}`);
  cpSync(join(serverRoot, "templates/starter"), path, { recursive: true });
  await git.init(path);
  const project: ProjectRow = {
    id: randomUUID(),
    name,
    path,
    port: projects.nextPort(),
    session: null,
    note: null,
    lastRequest: prompt.slice(0, 200),
    updatedAt: Date.now(),
  };
  projects.insert(project);
  void send(project, prompt);
  return project;
}

/** One message from the user, through to a saved version. Reports problems in the chat instead of throwing. */
export async function send(project: ProjectRow, text: string, about?: About): Promise<void> {
  const { id, path: cwd } = project;
  const state: { run: Run | null; stopped: boolean } = { run: null, stopped: false };
  busy.set(id, state);
  emit(id, { t: "running", running: true });
  post(id, { kind: "user", text, ...(about ? { about: about.label } : {}) });
  projects.touch(id, text);

  try {
    // The agent may add packages, which must not race the first install.
    await openPreview(project);
    if (state.stopped) {
      post(id, { kind: "problem", code: "stopped", text: "" });
      return;
    }
    const prompt = [project.note, about?.context, text].filter(Boolean).join("\n\n");
    projects.setNote(id, null);
    const problem = await converse(project, prompt, state);
    const version = await git.save(cwd, text);
    if (version) post(id, { kind: "version", ...version });
    if (problem) post(id, { kind: "problem", ...problem });
  } catch (error) {
    post(id, { kind: "problem", code: "failed", text: error instanceof Error ? error.message : String(error) });
  } finally {
    busy.delete(id);
    emit(id, { t: "running", running: false });
  }
}

function converse(project: ProjectRow, prompt: string, state: { run: Run | null }) {
  const { id } = project;
  type TextItem = Extract<ChatItem, { kind: "text" }>;
  type StepItem = Extract<ChatItem, { kind: "step" }>;
  const texts = new Map<string, TextItem>();
  const steps = new Map<string, { item: StepItem; detail: string }>();

  // Tokens arrive far faster than anyone can see. One message per tick keeps the socket and the UI quiet.
  const pending = new Map<number, string>();
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    for (const [item, delta] of pending) emit(id, { t: "text", id: item, delta });
    pending.clear();
  };

  return new Promise<{ code: Extract<ChatItem, { kind: "problem" }>["code"]; text: string; resetsAt?: number | undefined } | null>(
    (resolve) => {
      state.run = runClaude({ cwd: project.path, session: project.session, prompt }, (event) => {
        switch (event.t) {
          case "session":
            projects.setSession(id, event.id);
            break;
          case "text-start":
            texts.set(event.key, post(id, { kind: "text", text: "" }) as TextItem);
            break;
          case "text": {
            const item = texts.get(event.key);
            if (!item) break;
            item.text += event.delta;
            pending.set(item.id, (pending.get(item.id) ?? "") + event.delta);
            timer ??= setTimeout(flush, 40);
            break;
          }
          case "text-end": {
            const item = texts.get(event.key);
            if (!item) break;
            flush();
            texts.delete(event.key);
            update(id, item);
            break;
          }
          case "step": {
            const { key, action, label, detail } = event;
            const known = steps.get(key);
            if (known) {
              Object.assign(known.item, { action, label });
              known.detail = detail ?? "";
              update(id, known.item, detail);
            } else {
              const item = post(id, { kind: "step", action, label, state: "running" }, detail) as StepItem;
              steps.set(key, { item, detail: detail ?? "" });
            }
            break;
          }
          case "step-end": {
            const step = steps.get(event.key);
            if (!step) break;
            step.item.state = event.ok ? "done" : "failed";
            update(id, step.item, `${step.detail}\n\n${event.output.slice(0, 20_000)}`.trim());
            steps.delete(event.key);
            break;
          }
          case "end":
            flush();
            // Whatever was still open when the run ended is saved as it stands.
            for (const item of texts.values()) update(id, item);
            for (const { item } of steps.values()) update(id, { ...item, state: "stopped" });
            resolve(event.problem);
        }
      });
    },
  );
}

export function stop(id: string) {
  const state = busy.get(id);
  if (!state) return;
  state.stopped = true;
  state.run?.stop();
}

export async function restore(project: ProjectRow, sha: string) {
  const { id, path: cwd } = project;
  const target = (await git.versions(cwd)).find((v) => v.sha === sha);
  if (!target) throw new Error("That version no longer exists.");
  // "Back to: Back to: x" helps nobody.
  const label = target.label.replace(/^Back to: /, "");
  busy.set(id, { run: null, stopped: false });
  emit(id, { t: "running", running: true });
  try {
    const saved = await git.restore(cwd, sha, `Back to: ${label}`);
    if (!saved) return;
    await installPackages(cwd);
    projects.setNote(
      id,
      `(The user went back to an earlier version of the app, "${label}". Files may differ from what you remember; read them again before editing.)`,
    );
    post(id, { kind: "restored", label });
  } finally {
    busy.delete(id);
    emit(id, { t: "running", running: false });
  }
}

/** Forget the project. The folder is the user's, so it stays exactly where it is. */
export function forget(project: ProjectRow) {
  stop(project.id);
  closePreview(project.id);
  projects.remove(project.id);
}

export const history = items.page;
