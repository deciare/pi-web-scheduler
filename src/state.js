/**
 * Scheduler state and the run ledger are ordinary files.
 *
 * `.state.json` holds only what must survive a restart: which occurrence ran
 * last, and what happened to the last dispatch. It is not a record — the ledger
 * is. If it is lost, the scheduler still works; the worst case is a repeated
 * occurrence, never a lost definition.
 *
 * Writes are atomic (temp file + rename) so a crash mid-write cannot leave a
 * half-state that looks valid.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const VERSION = 1;

export function emptyState() {
  return { version: VERSION, tasks: {} };
}

/**
 * Read state. A missing file is normal (first run). A corrupt file is reported
 * rather than thrown: refusing to schedule forever because one JSON file broke
 * would be the worse failure.
 */
export async function readState(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { state: emptyState(), warning: undefined };
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    if (parsed.version !== VERSION) throw new Error(`unsupported version ${String(parsed.version)}`);
    const tasks = parsed.tasks;
    if (tasks === null || typeof tasks !== "object" || Array.isArray(tasks)) throw new Error("tasks must be an object");
    return { state: { version: VERSION, tasks }, warning: undefined };
  } catch (error) {
    return {
      state: emptyState(),
      warning: `state file is unreadable (${error instanceof Error ? error.message : String(error)}); starting from an empty state`,
    };
  }
}

export async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/** The per-task slice of state, created on first use. */
export function taskState(state, slug) {
  if (state.tasks[slug] === undefined) state.tasks[slug] = {};
  return state.tasks[slug];
}
