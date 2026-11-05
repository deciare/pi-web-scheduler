#!/usr/bin/env node
/**
 * Print the next occurrence of every task in ~/airi/automations.
 * Reads the same files the daemon does, so it answers "did my edit land?" without
 * waiting for a tick or a restart.
 *
 *   node scripts/next.js
 *   node scripts/next.js --directory /path/to/automations
 */

import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { nextAfter, zonedParts } from "../src/cron.js";
import { loadDefinitions } from "../src/definition.js";

const args = process.argv.slice(2);
let directory = join(homedir(), "airi", "automations");
const at = args.indexOf("--directory");
if (at >= 0) directory = resolve(args[at + 1]);

const { definitions, errors } = await loadDefinitions(directory);
if (definitions.length === 0) console.log(`(no tasks in ${directory})`);
const now = new Date();

for (const definition of definitions) {
  const state = definition.enabled ? "" : "  [disabled]";
  if (definition.schedule.kind === "once") {
    const when = new Date(definition.schedule.at);
    const status = when.getTime() <= now.getTime() ? "overdue" : "scheduled";
    console.log(`${definition.slug.padEnd(18)} once  ${definition.schedule.at} (${status})${state}`);
    continue;
  }
  const next = nextAfter(definition.schedule.cron, definition.timezone, now);
  const local = next === null ? "never within 400 days" : zonedParts(next.at, definition.timezone);
  const rendered = local === "never within 400 days"
    ? local
    : `${String(local.year)}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")} ${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")} ${definition.timezone}`;
  console.log(`${definition.slug.padEnd(18)} ${definition.schedule.expression.padEnd(14)} next ${rendered}${state}`);
}

for (const error of errors) console.log(`ERROR ${error.message}`);
