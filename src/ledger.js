/**
 * Append-only run ledger, in the house's one-line-per-event shape:
 *
 *   2026-11-05 07:15 EST | journal | scheduled | 2026-11-05T07:15 | dispatched | session=01a1... |
 *
 * Append-only means a reader can trust order and never sees a rewritten past.
 * The ledger is the record; the state file is a cache.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** `YYYY-MM-DD HH:mm TZ` for a real instant in the task's timezone. */
export function stamp(instant, timeZone) {
  const date = instant instanceof Date ? instant : new Date(instant);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")} ${value("hour")}:${value("minute")} ${value("timeZoneName")}`;
}

/** One ledger line. Fields are positional; `|` never appears inside a field. */
export function ledgerLine({ instant, timeZone, slug, trigger, occurrence, status, sessionId, note }) {
  const clean = (text) => String(text ?? "").replaceAll("|", "/").replaceAll("\n", " ");
  const session = sessionId === undefined ? "" : ` session=${sessionId}`;
  return `${stamp(instant, timeZone)} | ${clean(slug)} | ${clean(trigger)} | ${clean(occurrence)} | ${clean(status)}${session} | ${clean(note)}\n`;
}

export async function appendLedger(path, line) {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, line, "utf8");
}
