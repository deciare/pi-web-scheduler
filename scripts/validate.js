#!/usr/bin/env node
/**
 * Validate every automation definition against *this copy* of the scheduler.
 *
 * The failure this exists for is skew: a definition uses a front-matter key the
 * running plugin does not know, so the scheduler rejects the file and quietly
 * stops running that task. A local check is only worth anything if it names the
 * parser it used, so the banner prints this package's own name, version and
 * path. Run it from the installed copy to ask "will the daemon accept these?",
 * and from the source tree to ask "will the next install?".
 *
 *   node scripts/validate.js
 *   node scripts/validate.js --directory /path/to/automations
 *
 * Exit 0 when every file parses, 1 when any does not.
 */

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { loadDefinitions } from "../src/definition.js";
import { nextAfter, zonedParts } from "../src/cron.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

const args = process.argv.slice(2);
const at = args.indexOf("--directory");
const directory = at >= 0 ? resolve(args[at + 1]) : join(homedir(), "airi", "automations");

const { definitions, errors } = await loadDefinitions(directory);

console.log(`${manifest.name} ${manifest.version} — ${root}`);
console.log(`directory: ${directory}\n`);

const now = new Date();
for (const definition of definitions) {
  const when = definition.schedule.kind === "once"
    ? `once ${definition.schedule.at}`
    : `${definition.schedule.expression} (${definition.timezone})`;
  const next = definition.schedule.kind === "once"
    ? ""
    : (() => {
      const found = nextAfter(definition.schedule.cron, definition.timezone, now);
      if (found === null) return "  next: never within 400 days";
      const parts = zonedParts(found.at, definition.timezone);
      const two = (value) => String(value).padStart(2, "0");
      return `  next: ${String(parts.year)}-${two(parts.month)}-${two(parts.day)} ${two(parts.hour)}:${two(parts.minute)} ${definition.timezone}`;
    })();
  const extras = [
    definition.enabled ? "" : "disabled",
    definition.hosts === undefined ? "" : `host=${definition.hosts.join(",")}`,
    definition.folder === undefined ? "" : `folder=${definition.folder}`,
    definition.archive === false ? "keep-open" : "",
  ].filter((part) => part !== "");
  console.log(`${definition.slug.padEnd(20)} ${when}${next}${extras.length === 0 ? "" : `  [${extras.join(" ")}]`}`);
}

for (const error of errors) console.log(`ERROR ${error.message}`);
console.log(`\n${definitions.length} task(s), ${errors.length} error(s)`);

process.exit(errors.length === 0 ? 0 : 1);
