import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAutomationsApi, lastRuns, withEnabled } from "../src/automations.js";
import { createPeer } from "../src/peer.js";

const journal = `---
name: Daily Journal
schedule: "15 12 * * *"
timezone: UTC
workspace: /data/home/airi
folder: Continuity
---

Write the journal.
`;

const heartbeat = `---
name: Heartbeat
schedule: "0 5,11,17,23 * * *"
timezone: UTC
workspace: /data/home/airi
host: val
---

Be.
`;

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "automations-"));
  const state = join(directory, ".state");
  await mkdir(state, { recursive: true });
  await writeFile(join(directory, "journal.md"), journal, "utf8");
  await writeFile(join(directory, "heartbeat.md"), heartbeat, "utf8");
  await writeFile(
    join(state, "ledger.md"),
    [
      "2026-12-11 06:00 EST | journal | scheduled | 2026-12-11T11:00 | dispatched session=01a1 | tick",
      "2026-12-11 09:00 EST | journal | manual | manual-2026-12-11T14:00:00Z | dispatched session=01a2 | run-now",
      "",
    ].join("\n"),
    "utf8",
  );
  const api = createAutomationsApi({
    directory,
    requestsDirectory: join(state, "requests"),
    ledgerPath: join(state, "ledger.md"),
    now: () => new Date("2026-12-11T17:00:00Z"),
    hostIdentity: "val",
  });
  return { directory, state, api };
}

test("list renders next runs, last runs and host match", async () => {
  const { api, directory } = await fixture();
  const result = await api.list();
  assert.equal(result.directory, directory);
  assert.equal(result.automations.length, 2);

  const journalEntry = result.automations.find((entry) => entry.slug === "journal");
  assert.equal(journalEntry.next.at, "2026-12-12T12:15:00.000Z");
  assert.equal(journalEntry.next.local, "2026-12-12 12:15");
  assert.equal(journalEntry.last.status, "dispatched");
  assert.equal(journalEntry.last.sessionId, "01a2");
  assert.equal(journalEntry.last.trigger, "manual");
  assert.equal(journalEntry.hostMatch, true);

  const heartbeatEntry = result.automations.find((entry) => entry.slug === "heartbeat");
  assert.equal(heartbeatEntry.next.at, "2026-12-11T23:00:00.000Z");
  assert.equal(heartbeatEntry.last, null);
  assert.equal(heartbeatEntry.hostMatch, true);
});

test("list reports a broken definition without hiding the others", async () => {
  const { api, directory } = await fixture();
  await writeFile(join(directory, "broken.md"), "no front matter here\n", "utf8");
  const result = await api.list();
  assert.equal(result.automations.length, 2);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].message, /front matter/u);
});

test("host match is false on a machine the task excludes", async () => {
  const { state } = await fixture();
  const api = createAutomationsApi({
    directory: state.replace(/\/\.state$/u, ""),
    requestsDirectory: join(state, "requests"),
    ledgerPath: join(state, "ledger.md"),
    now: () => new Date("2026-12-11T17:00:00Z"),
    hostIdentity: "weiss",
  });
  const result = await api.list();
  assert.equal(result.automations.find((entry) => entry.slug === "heartbeat").hostMatch, false);
  assert.equal(result.hostIdentity, "weiss");
});

test("run drops a request file and the tick would consume it", async () => {
  const { api, state } = await fixture();
  const result = await api.run({ slug: "journal" });
  assert.equal(result.queued, true);
  const names = await readdir(join(state, "requests"));
  assert.equal(names.length, 1);
  assert.match(names[0], /^journal-\d+\.json$/u);
  assert.deepEqual(JSON.parse(await readFile(join(state, "requests", names[0]), "utf8")), { slug: "journal" });
});

test("setEnabled flips the value and keeps the rest of the file byte-identical", async () => {
  const { api, directory } = await fixture();
  await api.setEnabled({ slug: "journal", enabled: false });
  const after = await readFile(join(directory, "journal.md"), "utf8");
  assert.equal(
    after,
    journal.replace("folder: Continuity", "folder: Continuity\nenabled: false"),
  );
  const listed = await api.list();
  assert.equal(listed.automations.find((entry) => entry.slug === "journal").enabled, false);
});

test("withEnabled replaces an existing value and its comment stays put", () => {
  const text = `---\nname: X\nschedule: "0 1 * * *"\ntimezone: UTC\nworkspace: /tmp\nenabled: true  # off in December\n---\n\nBody.\n`;
  assert.equal(
    withEnabled(text, false),
    `---\nname: X\nschedule: "0 1 * * *"\ntimezone: UTC\nworkspace: /tmp\nenabled: false  # off in December\n---\n\nBody.\n`,
  );
});

test("write rejects an invalid definition and leaves the file alone", async () => {
  const { api, directory } = await fixture();
  await assert.rejects(
    () => api.write({ slug: "journal", text: "---\nname: Broken\n---\n\nNo schedule.\n" }),
    /schedule|at/u,
  );
  assert.equal(await readFile(join(directory, "journal.md"), "utf8"), journal);
});

test("write replaces a valid definition and re-reads as the new one", async () => {
  const { api } = await fixture();
  const updated = journal.replace("Write the journal.", "Write the journal, twice.");
  const result = await api.write({ slug: "journal", text: updated });
  assert.equal(result.summary.name, "Daily Journal");
  assert.equal((await api.read({ slug: "journal" })).text, updated);
});

test("remove archives instead of deleting", async () => {
  const { api, directory, state } = await fixture();
  const result = await api.remove({ slug: "heartbeat" });
  assert.match(result.archived, /\.state\/archive\/heartbeat-.*\.md$/u);
  assert.equal(await readFile(result.archived, "utf8"), heartbeat);
  const names = await readdir(directory);
  assert.equal(names.includes("heartbeat.md"), false);
  assert.deepEqual(await readdir(join(state, "archive")), [result.archived.split("/").at(-1)]);
});

test("an unknown slug is an error, not a new file", async () => {
  const { api, directory } = await fixture();
  await assert.rejects(() => api.read({ slug: "nope" }), /no task named nope/u);
  assert.equal((await readdir(directory)).includes("nope.md"), false);
  await assert.rejects(() => api.run({ slug: "../escape" }), /plain task file name/u);
});

test("the peer wraps results and failures in envelopes", async () => {
  const { api } = await fixture();
  const peer = createPeer(api);
  const listed = await peer.request({ operation: "automations.list", input: {} });
  assert.equal(listed.ok, true);
  assert.equal(listed.data.automations.length, 2);

  const missing = await peer.request({ operation: "automations.read", input: { slug: "nope" } });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "ENOENT");

  const unknown = await peer.request({ operation: "automations.explode", input: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "EINVAL");
});

test("peer replies are plain JSON, with no undefined record properties", async () => {
  const { api } = await fixture();
  const peer = createPeer(api);
  const listed = await peer.request({ operation: "automations.list", input: {} });
  assert.equal(listed.ok, true);
  // The host rejects a reply containing undefined (an omitted model, a cron
  // schedule's absent `at`), so the peer must have dropped those keys.
  const undefinedPaths = [];
  (function walk(value, path) {
    if (value === undefined) { undefinedPaths.push(path); return; }
    if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    }
  })(listed, "reply");
  assert.deepEqual(undefinedPaths, []);
  assert.equal(Object.hasOwn(listed.data.automations[0], "model"), false);
  assert.equal("at" in listed.data.automations[0].schedule, false);
});

test("lastRuns keeps the newest line per slug and strips the session field", () => {
  const last = lastRuns(
    [
      "2026-12-11 06:00 EST | journal | scheduled | a | dispatched session=01a1 | tick",
      "2026-12-11 09:00 EST | journal | manual | b | error | boom",
      "",
    ].join("\n"),
  );
  assert.equal(last.get("journal").status, "error");
  assert.equal(last.get("journal").note, "boom");
  assert.equal(last.get("journal").sessionId, undefined);
});
