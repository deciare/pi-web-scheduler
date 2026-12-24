/**
 * Task definitions are Markdown files with a small front-matter block.
 *
 * The file is the source of truth. Nothing caches a definition: every tick
 * re-reads the directory, so editing a file changes the schedule immediately
 * and git history is the revision log.
 *
 *   ---
 *   name: Daily Journal
 *   schedule: "15 7 * * *"        # or: at: 2026-11-06T09:00:00-05:00
 *   timezone: America/New_York
 *   workspace: /data/home/airi
 *   model: openrouter/@preset/mimo-v2-6-pro   # optional
 *   thinking_level: high                      # optional: pi-friend-memory's key name
 *   enabled: true                             # optional, default true
 *   archive: false                            # optional, default true
 *   host: val                                 # optional: only on these hosts
 *   folder: Beats                             # optional: file the session here
 *   ---
 *
 *   The prompt, verbatim.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { assertTimezone, parseCron } from "./cron.js";

const MAX_PROMPT_BYTES = 48 * 1024;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const KNOWN_KEYS = new Set([
  "name",
  "schedule",
  "at",
  "timezone",
  "workspace",
  "model",
  "thinking_level",
  "thinkingLevel",
  "enabled",
  "archive",
  "host",
  "folder",
]);

/** Parse `key: value` front matter. Values are plain or single/double quoted; no nesting. */
function parseFrontMatter(text, file) {
  const lines = text.split(/\r?\n/u);
  if (lines[0]?.trim() !== "---") throw new Error(`${file}: missing front matter (first line must be ---)`);
  const fields = {};
  let index = 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "---") break;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = line.match(/^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/u);
    if (match === null) throw new Error(`${file}: cannot parse front-matter line: ${line.trim()}`);
    const key = match[1];
    if (!KNOWN_KEYS.has(key)) throw new Error(`${file}: unknown front-matter key: ${key}`);
    let value = match[2].trim();
    const quoted = value.match(/^(['"])(.*?)\1/u);
    if (quoted !== null) {
      value = quoted[2];
    } else {
      const comment = value.search(/\s#/u);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    fields[key] = value;
  }
  if (index >= lines.length) throw new Error(`${file}: front matter is not closed with ---`);
  const body = lines.slice(index + 1).join("\n").trim();
  return { fields, body };
}

function optional(value, file, key) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${file}: ${key} must be a string`);
  return value;
}

function folderName(value, file) {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (name === "") throw new Error(`${file}: folder must not be empty`);
  if (name.length > 200) throw new Error(`${file}: folder must be at most 200 characters`);
  return name;
}

function parseBoolean(value, file, key) {
  if (value === undefined || value === "") return true;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${file}: ${key} must be true or false`);
}

/** Turn one file's text into a validated definition. Throws with the file name in the message. */
export function parseDefinition(text, file) {
  const { fields, body } = parseFrontMatter(text, file);
  const name = optional(fields.name, file, "name");
  if (name === undefined) throw new Error(`${file}: name is required`);
  const workspace = optional(fields.workspace, file, "workspace");
  if (workspace === undefined) throw new Error(`${file}: workspace is required (an absolute path)`);
  if (!workspace.startsWith("/")) throw new Error(`${file}: workspace must be an absolute path`);
  const timezone = assertTimezone(optional(fields.timezone, file, "timezone"));
  if (body === "") throw new Error(`${file}: prompt body is empty`);
  if (Buffer.byteLength(body, "utf8") > MAX_PROMPT_BYTES) throw new Error(`${file}: prompt exceeds 48 KiB`);

  const scheduleText = optional(fields.schedule, file, "schedule");
  const at = optional(fields.at, file, "at");
  if ((scheduleText === undefined) === (at === undefined)) {
    throw new Error(`${file}: exactly one of schedule (cron) or at (ISO timestamp) is required`);
  }
  let schedule;
  if (scheduleText !== undefined) {
    schedule = { kind: "cron", cron: parseCron(scheduleText), expression: scheduleText.trim() };
  } else {
    if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(at) || !Number.isFinite(Date.parse(at))) {
      throw new Error(`${file}: at must be an ISO timestamp with an explicit UTC offset`);
    }
    schedule = { kind: "once", at: new Date(at).toISOString() };
  }

  const model = optional(fields.model, file, "model");
  // `thinking_level` is pi-friend-memory's spelling; `thinkingLevel` is this
  // definition format's older one. Both are read, one at a time.
  const snakeLevel = optional(fields.thinking_level, file, "thinking_level");
  const camelLevel = optional(fields.thinkingLevel, file, "thinkingLevel");
  if (snakeLevel !== undefined && camelLevel !== undefined) {
    throw new Error(`${file}: give either thinking_level or thinkingLevel, not both`);
  }
  const thinkingLevel = snakeLevel ?? camelLevel;
  if (thinkingLevel !== undefined && !THINKING_LEVELS.includes(thinkingLevel)) {
    throw new Error(`${file}: thinking_level must be one of ${THINKING_LEVELS.join(", ")}`);
  }

  return Object.freeze({
    slug: basename(file, ".md"),
    name,
    workspace: resolve(workspace),
    timezone,
    schedule,
    model,
    thinkingLevel,
    enabled: parseBoolean(fields.enabled, file, "enabled"),
    // Whether the dispatched session may archive itself when the run needs no
    // attention. On by default: a routine run is scaffolding, and its artifact
    // is the point. Off for tasks whose conversation is meant to be read.
    archive: parseBoolean(fields.archive, file, "archive"),
    // Comma-separated host identities this task may run on, matched against
    // HOST_IDENTITY. Absent means anywhere.
    hosts: optional(fields.host, file, "host")?.split(",").map((name) => name.trim()).filter((name) => name !== ""),
    // A folder-tree name to file the dispatched conversation into. Absent means
    // the session lands wherever pi-web puts it; a pi-web without the folder
    // patches ignores this rather than failing the run.
    folder: folderName(optional(fields.folder, file, "folder"), file),
    prompt: body,
    file,
  });
}

/**
 * Read every `*.md` in the definitions directory. Returns valid definitions and
 * per-file errors: one broken file must never stop the others from running.
 */
export async function loadDefinitions(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const definitions = [];
  const errors = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    const file = join(directory, entry.name);
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      definitions.push(parseDefinition(await readFile(file, "utf8"), file));
    } catch (error) {
      errors.push({ file, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { definitions, errors };
}
