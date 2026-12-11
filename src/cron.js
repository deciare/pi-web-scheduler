/**
 * Five-field cron matching and occurrence search, without a dependency.
 *
 * The schedule is interpreted in the task's IANA timezone: matching is decided
 * against the local wall clock, not against UTC or elapsed time, so a daily
 * 07:15 stays 07:15 across a DST change.
 */

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "dayOfMonth", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "dayOfWeek", min: 0, max: 7 },
];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Parse one field into a sorted array of integers. Throws on anything unrecognised. */
function parseField(text, field) {
  const values = new Set();
  for (const part of text.split(",")) {
    const piece = part.trim();
    if (piece === "") throw new Error(`empty list item in ${field.name} field`);
    const stepMatch = piece.match(/^([^/]+)\/(\d+)$/u);
    let rangeText = piece;
    let step = 1;
    if (stepMatch !== null) {
      rangeText = stepMatch[1];
      step = Number(stepMatch[2]);
      if (!Number.isInteger(step) || step < 1) throw new Error(`invalid step in ${field.name} field: ${piece}`);
    }
    let low;
    let high;
    if (rangeText === "*") {
      low = field.min;
      high = field.max;
    } else if (rangeText.includes("-")) {
      const [a, b] = rangeText.split("-");
      low = Number(a);
      high = Number(b);
    } else {
      low = Number(rangeText);
      high = stepMatch === null ? low : field.max;
    }
    if (!Number.isInteger(low) || !Number.isInteger(high)) throw new Error(`invalid value in ${field.name} field: ${piece}`);
    if (low < field.min || high > field.max || low > high) {
      throw new Error(`${field.name} field out of range (${String(field.min)}-${String(field.max)}): ${piece}`);
    }
    for (let value = low; value <= high; value += step) values.add(value);
  }
  if (values.size === 0) throw new Error(`empty ${field.name} field`);
  return [...values].sort((a, b) => a - b);
}

/**
 * Parse a deterministic five-field cron expression.
 * `H` (randomised) and macros are rejected: an occurrence must be predictable.
 */
export function parseCron(expression) {
  if (typeof expression !== "string") throw new Error("cron expression must be a string");
  if (/[A-Za-z]/u.test(expression)) {
    throw new Error("cron expression must use numbers and ranges, not names or macros");
  }
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have five fields (minute hour day month weekday), got ${String(fields.length)}`);
  }
  const parsed = {};
  fields.forEach((text, index) => {
    parsed[FIELDS[index].name] = parseField(text, FIELDS[index]);
  });
  // Day-of-week 7 is Sunday, the same day as 0. Normalise so set membership works.
  if (parsed.dayOfWeek.includes(7)) {
    parsed.dayOfWeek = [...new Set(parsed.dayOfWeek.map((day) => (day === 7 ? 0 : day)))].sort((a, b) => a - b);
  }
  const star = (text) => text === "*";
  return Object.freeze({
    expression: expression.trim(),
    minute: parsed.minute,
    hour: parsed.hour,
    dayOfMonth: parsed.dayOfMonth,
    month: parsed.month,
    dayOfWeek: parsed.dayOfWeek,
    dayOfMonthRestricted: !star(fields[2]),
    dayOfWeekRestricted: !star(fields[4]),
  });
}

/** Local wall-clock parts for an instant in an IANA timezone. Throws on an unknown zone. */
const FORMATTERS = new Map();

function formatterFor(timeZone) {
  let formatter = FORMATTERS.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    });
    FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

export function zonedParts(instant, timeZone) {
  const date = instant instanceof Date ? instant : new Date(instant);
  const formatter = formatterFor(timeZone);
  const values = {};
  let weekday;
  for (const part of formatter.formatToParts(date)) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type !== "literal") values[part.type] = part.value;
  }
  const dayOfWeek = WEEKDAYS.indexOf(weekday);
  if (dayOfWeek < 0) throw new Error(`could not read weekday for time zone ${timeZone}`);
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    dayOfWeek,
  };
}

/** Does this cron match the local minute described by `parts`? */
export function matches(cron, parts) {
  if (!cron.hour.includes(parts.hour) || !cron.minute.includes(parts.minute)) return false;
  if (!cron.month.includes(parts.month)) return false;
  const domMatch = cron.dayOfMonth.includes(parts.day);
  const dowMatch = cron.dayOfWeek.includes(parts.dayOfWeek);
  if (cron.dayOfMonthRestricted && cron.dayOfWeekRestricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/** Stable identity for one occurrence: its local wall-clock minute. */
export function occurrenceKey(parts) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${String(parts.year)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** Validate an IANA timezone by asking ICU to format in it. */
export function assertTimezone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.trim() === "") throw new Error("timezone must be a non-empty IANA name");
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date(0));
  } catch {
    throw new Error(`unknown IANA timezone: ${timeZone}`);
  }
  return timeZone;
}

const MINUTE_MS = 60_000;

/**
 * Next matching instant strictly after `after`, or null within `horizonDays`.
 * Minute granularity, evaluated on the wall clock, so DST gaps and repeats are
 * handled by ICU rather than by arithmetic on UTC offsets.
 */
export function nextAfter(cron, timeZone, after, horizonDays = 400) {
  const start = Math.floor((after instanceof Date ? after.getTime() : new Date(after).getTime()) / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = start + horizonDays * 24 * 60 * MINUTE_MS;
  for (let instant = start; instant <= limit; instant += MINUTE_MS) {
    const parts = zonedParts(instant, timeZone);
    if (matches(cron, parts)) return { at: new Date(instant), key: occurrenceKey(parts) };
  }
  return null;
}
