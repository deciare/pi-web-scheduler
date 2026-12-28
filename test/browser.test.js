import assert from "node:assert/strict";
import test from "node:test";
import { escapeHtml, lastLabel, nextLabel, scheduleLabel } from "../browser/pi-web-plugin.js";

test("scheduleLabel renders cron and one-off schedules", () => {
  assert.equal(scheduleLabel({ kind: "cron", expression: "0 5,11,17,23 * * *" }), "cron 0 5,11,17,23 * * *");
  assert.equal(scheduleLabel({ kind: "once", at: "2026-12-27T18:45:00Z" }), "once at 2026-12-27T18:45:00Z");
  assert.equal(scheduleLabel(undefined), "—");
});

test("nextLabel shows the local stamp and flags an overdue one-off", () => {
  assert.equal(nextLabel({ local: "2026-12-27 12:00", status: "scheduled" }), "2026-12-27 12:00");
  assert.equal(nextLabel({ local: "2026-12-27 12:00", status: "overdue" }), "2026-12-27 12:00 (overdue)");
  assert.equal(nextLabel(null), "—");
});

test("lastLabel renders the ledger line, trigger and note", () => {
  assert.equal(lastLabel(null), "never");
  assert.equal(
    lastLabel({ at: "2026-12-27 06:00 EST", trigger: "scheduled", status: "dispatched session=01a2", note: "tick" }),
    "dispatched session=01a2 · 2026-12-27 06:00 EST — tick",
  );
  assert.equal(
    lastLabel({ at: "2026-12-27 09:00 EST", trigger: "manual", status: "dispatched", note: "" }),
    "dispatched (manual) · 2026-12-27 09:00 EST",
  );
});

test("escapeHtml neutralises markup in names, notes and errors", () => {
  assert.equal(escapeHtml(`<script>"x"&'y'</script>`), "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;");
});
