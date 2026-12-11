/**
 * The file-native operations behind a future automations panel.
 *
 * Nothing here stores state of its own: every call reads the definitions, the
 * ledger, or the requests directory, and every mutation is an ordinary file
 * write or a request-file drop. That is the whole reason this scheduler exists
 * instead of the SQLite one, so the API must not become a second authority.
 *
 * The shape is deliberately transport-free — no HTTP, no plugin API — so it can
 * be tested against a temporary directory and later wired to the plugin's
 * `peer.request` without change.
 *
 *   list()                       every definition, its next run, its last run
 *   read({ slug })               one file verbatim, plus its parsed summary
 *   write({ slug, text })        replace a file, validated before it lands
 *   setEnabled({ slug, enabled })  s/^enabled: .../ in place, comments kept
 *   run({ slug })                drop a dispatch request; the next tick consumes it
 *   remove({ slug })             move into .state/archive, never delete
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nextAfter, zonedParts } from "./cron.js";
import { loadDefinitions, parseDefinition } from "./definition.js";

export class AutomationsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AutomationsError";
    this.code = code;
  }
}

/** Slugs are file basenames without the extension; nothing else may reach the filesystem. */
function slugOf(input) {
  const slug = typeof input === "object" && input !== null ? input.slug : undefined;
  if (typeof slug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(slug)) {
    throw new AutomationsError("EINVAL", "slug must be a plain task file name without the .md extension");
  }
  return slug;
}

async function findDefinition(directory, slug) {
  const { definitions } = await loadDefinitions(directory);
  const definition = definitions.find((candidate) => candidate.slug === slug);
  if (definition === undefined) throw new AutomationsError("ENOENT", `no task named ${slug}`);
  return definition;
}

/** Write a file so a reader never sees half of it. */
async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${Date.now()}-${randomUUID()}.tmp`);
  await writeFile(temporary, text, "utf8");
  await rename(temporary, path);
}

/** `YYYY-MM-DD HH:mm` in the task's own zone. */
function localStamp(instant, timeZone) {
  const parts = zonedParts(instant, timeZone);
  const pad = (value) => String(value).padStart(2, "0");
  return `${String(parts.year)}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** The next occurrence, rendered the same way `scripts/next.js` renders it. */
function nextRun(definition, now) {
  if (definition.schedule.kind === "once") {
    const at = new Date(definition.schedule.at);
    return {
      at: at.toISOString(),
      local: localStamp(at, definition.timezone),
      timezone: definition.timezone,
      status: at.getTime() <= now.getTime() ? "overdue" : "scheduled",
    };
  }
  const next = nextAfter(definition.schedule.cron, definition.timezone, now);
  if (next === null) return null;
  return {
    at: next.at.toISOString(),
    local: localStamp(next.at, definition.timezone),
    timezone: definition.timezone,
    status: "scheduled",
  };
}

/**
 * The last ledger line for each slug. The ledger is append-only, so the last
 * match is the latest run; a field never contains `|` (ledger.js replaces it).
 */
export function lastRuns(ledgerText) {
  const last = new Map();
  for (const line of ledgerText.split("\n")) {
    if (line.trim() === "") continue;
    const fields = line.split("|").map((field) => field.trim());
    if (fields.length < 5) continue;
    const [stamp, slug, trigger, occurrence, statusField, ...noteParts] = fields;
    const sessionMatch = statusField.match(/^(.*?)\s+session=(\S+)$/u);
    const entry = {
      at: stamp,
      trigger,
      occurrence,
      status: sessionMatch === null ? statusField : sessionMatch[1],
      sessionId: sessionMatch === null ? undefined : sessionMatch[2],
      note: noteParts.join(" | "),
    };
    last.delete(slug);
    last.set(slug, entry);
  }
  return last;
}

/** The definition as the panel needs it: enough to render, never the prompt body. */
export function summaryOf(definition, now, last) {
  return {
    slug: definition.slug,
    name: definition.name,
    schedule: {
      kind: definition.schedule.kind,
      expression: definition.schedule.expression,
      at: definition.schedule.kind === "once" ? definition.schedule.at : undefined,
    },
    timezone: definition.timezone,
    enabled: definition.enabled,
    workspace: definition.workspace,
    model: definition.model,
    thinkingLevel: definition.thinkingLevel,
    archive: definition.archive,
    hosts: definition.hosts,
    folder: definition.folder,
    next: nextRun(definition, now),
    last: last.get(definition.slug) ?? null,
  };
}

/**
 * Rewrite only the `enabled` value, leaving every other byte of the front
 * matter alone — comments, quoting, key order. A missing key is inserted
 * immediately above the closing `---`.
 */
export function withEnabled(text, enabled) {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") throw new AutomationsError("EINVAL", "definition has no front matter");
  let close = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      close = index;
      break;
    }
  }
  if (close < 0) throw new AutomationsError("EINVAL", "front matter is not closed with ---");
  const wanted = `enabled: ${enabled ? "true" : "false"}`;
  let replaced = false;
  for (let index = 1; index < close; index += 1) {
    const match = lines[index].match(/^enabled:\s*(.*)$/u);
    if (match === null) continue;
    // Keep a trailing comment (`enabled: true  # off in December`) where it was.
    const comment = match[1].match(/(\s+#.*)$/u);
    lines[index] = comment === null ? wanted : `${wanted}${comment[1]}`;
    replaced = true;
    break;
  }
  if (!replaced) lines.splice(close, 0, wanted);
  return lines.join("\n");
}

/**
 * @param {{
 *   directory: string,
 *   requestsDirectory: string,
 *   ledgerPath: string,
 *   now?: () => Date,
 *   hostIdentity?: string,
 * }} options
 */
export function createAutomationsApi(options) {
  const { directory, requestsDirectory, ledgerPath, now = () => new Date(), hostIdentity } = options;

  async function ledger() {
    const text = await readFile(ledgerPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return lastRuns(text);
  }

  return {
    directory,

    async list() {
      const { definitions, errors } = await loadDefinitions(directory);
      const last = await ledger();
      const instant = now();
      return {
        directory,
        hostIdentity: hostIdentity ?? null,
        automations: definitions.map((definition) => ({
          ...summaryOf(definition, instant, last),
          hostMatch:
            hostIdentity === undefined ||
            definition.hosts === undefined ||
            definition.hosts.includes(hostIdentity),
        })),
        errors: errors.map((error) => ({ file: error.file, message: error.message })),
      };
    },

    async read(input) {
      const slug = slugOf(input);
      await findDefinition(directory, slug);
      const file = join(directory, `${slug}.md`);
      const text = await readFile(file, "utf8");
      const definition = parseDefinition(text, file);
      return { slug, file, text, summary: summaryOf(definition, now(), await ledger()) };
    },

    async write(input) {
      const slug = slugOf(input);
      const text = typeof input?.text === "string" ? input.text : "";
      const file = join(directory, `${slug}.md`);
      await findDefinition(directory, slug);
      // Validate before the write, not after: a rejected edit must leave the
      // running definition untouched.
      const definition = parseDefinition(text, file);
      await writeAtomic(file, text);
      return { slug, file, summary: summaryOf(definition, now(), await ledger()) };
    },

    async setEnabled(input) {
      const slug = slugOf(input);
      const enabled = input?.enabled;
      if (typeof enabled !== "boolean") throw new AutomationsError("EINVAL", "enabled must be true or false");
      const definition = await findDefinition(directory, slug);
      const file = join(directory, `${slug}.md`);
      const before = await readFile(file, "utf8");
      const after = withEnabled(before, enabled);
      // The rewrite must still parse; if it cannot, nothing is written.
      const reparsed = parseDefinition(after, file);
      if (after !== before) await writeAtomic(file, after);
      return { slug, file, summary: summaryOf(reparsed, now(), await ledger()) };
    },

    async run(input) {
      const slug = slugOf(input);
      const definition = await findDefinition(directory, slug);
      await mkdir(requestsDirectory, { recursive: true });
      const name = `${slug}-${Date.now()}.json`;
      await writeFile(join(requestsDirectory, name), `${JSON.stringify({ slug })}\n`, "utf8");
      return { slug, name, queued: true, timezone: definition.timezone };
    },

    async remove(input) {
      const slug = slugOf(input);
      const definition = await findDefinition(directory, slug);
      const file = join(directory, `${slug}.md`);
      const archive = join(directory, ".state", "archive");
      await mkdir(archive, { recursive: true });
      const stamp = now().toISOString().replaceAll(":", "-");
      const destination = join(archive, `${slug}-${stamp}.md`);
      await rename(file, destination);
      return { slug, archived: destination, name: definition.name };
    },
  };
}
