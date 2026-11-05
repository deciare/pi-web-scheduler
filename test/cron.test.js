import assert from "node:assert/strict";
import test from "node:test";
import { matches, nextAfter, occurrenceKey, parseCron, zonedParts } from "../src/cron.js";

const parts = (overrides = {}) => ({ year: 2026, month: 11, day: 5, hour: 7, minute: 15, dayOfWeek: 4, ...overrides });

test("parses a plain five-field expression", () => {
  const cron = parseCron("15 7 * * *");
  assert.deepEqual(cron.minute, [15]);
  assert.deepEqual(cron.hour, [7]);
  assert.equal(cron.dayOfMonthRestricted, false);
  assert.equal(cron.dayOfWeekRestricted, false);
});

test("stars match every value", () => {
  const cron = parseCron("* * * * *");
  for (const hour of [0, 7, 23]) assert.ok(matches(cron, parts({ hour, minute: 0 })));
});

test("steps, ranges and lists", () => {
  const cron = parseCron("*/15 9-11 1,15 * 1-5");
  assert.deepEqual(cron.minute, [0, 15, 30, 45]);
  assert.deepEqual(cron.hour, [9, 10, 11]);
  assert.deepEqual(cron.dayOfMonth, [1, 15]);
  assert.deepEqual(cron.dayOfWeek, [1, 2, 3, 4, 5]);
});

test("a start-with-step value runs to the field maximum", () => {
  assert.deepEqual(parseCron("5/20 * * * *").minute, [5, 25, 45]);
});

test("day-of-week 7 normalises to Sunday", () => {
  const cron = parseCron("0 3 * * 7");
  assert.deepEqual(cron.dayOfWeek, [0]);
  assert.ok(matches(cron, parts({ hour: 3, minute: 0, dayOfWeek: 0 })));
});

test("restricted day-of-month and day-of-week are ORed, as in cron", () => {
  const cron = parseCron("0 3 1 * 1");
  assert.ok(matches(cron, parts({ hour: 3, minute: 0, day: 1, dayOfWeek: 6 })), "the 1st is enough");
  assert.ok(matches(cron, parts({ hour: 3, minute: 0, day: 9, dayOfWeek: 1 })), "a Monday is enough");
  assert.equal(matches(cron, parts({ hour: 3, minute: 0, day: 9, dayOfWeek: 2 })), false);
});

test("a star day-of-week ANDs with a restricted day-of-month", () => {
  const cron = parseCron("0 3 1 * *");
  assert.ok(matches(cron, parts({ hour: 3, minute: 0, day: 1, dayOfWeek: 6 })));
  assert.equal(matches(cron, parts({ hour: 3, minute: 0, day: 2, dayOfWeek: 6 })), false);
});

test("rejects names, macros, out-of-range values and the wrong field count", () => {
  assert.throws(() => parseCron("0 9 * * MON"), /numbers and ranges/u);
  assert.throws(() => parseCron("H 9 * * *"), /numbers and ranges/u);
  assert.throws(() => parseCron("60 * * * *"), /out of range/u);
  assert.throws(() => parseCron("0 24 * * *"), /out of range/u);
  assert.throws(() => parseCron("0 9 * *"), /five fields/u);
  assert.throws(() => parseCron("0 9 * * 1,9"), /out of range/u);
  assert.throws(() => parseCron("*/0 * * * *"), /invalid step/u);
});

test("zoned parts read the local wall clock, not UTC", () => {
  const instant = new Date("2026-11-05T12:15:00Z");
  const newYork = zonedParts(instant, "America/New_York");
  assert.deepEqual(newYork, { year: 2026, month: 11, day: 5, hour: 7, minute: 15, dayOfWeek: 4 });
  const utc = zonedParts(instant, "UTC");
  assert.equal(utc.hour, 12);
});

test("occurrence keys are stable per local minute", () => {
  assert.equal(occurrenceKey(parts()), "2026-11-05T07:15");
  assert.equal(occurrenceKey(parts({ month: 1, day: 2, hour: 3, minute: 4 })), "2026-01-02T03:04");
});

test("nextAfter finds the same wall-clock time across a DST change", () => {
  const cron = parseCron("15 7 * * *");
  // 2026-11-01: US DST ends at 02:00. 07:15 is EST that day, EDT the day before.
  const next = nextAfter(cron, "America/New_York", new Date("2026-10-31T12:00:00Z"));
  assert.equal(next.key, "2026-11-01T07:15");
  assert.equal(next.at.toISOString(), "2026-11-01T12:15:00.000Z");
});

test("nextAfter is strictly after the given instant", () => {
  const cron = parseCron("0 * * * *");
  const at = new Date("2026-11-05T12:00:00Z");
  assert.equal(nextAfter(cron, "UTC", at).at.toISOString(), "2026-11-05T13:00:00.000Z");
});

test("nextAfter returns null when no occurrence falls inside the horizon", () => {
  // 31 February never happens; the annual horizon must run out rather than loop.
  assert.equal(nextAfter(parseCron("0 0 31 2 *"), "UTC", new Date("2026-01-01T00:00:00Z"), 40), null);
});
