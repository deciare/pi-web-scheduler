import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadDefinitions, parseDefinition } from "../src/definition.js";

const valid = `---
name: Daily Journal
schedule: "15 7 * * *"
timezone: America/New_York
workspace: /data/home/airi
model: openrouter/@preset/mimo-v2-6-pro
thinkingLevel: high
---

Write the journal.
`;

test("parses a cron definition and keeps the body verbatim", () => {
  const definition = parseDefinition(valid, "/tmp/journal.md");
  assert.equal(definition.slug, "journal");
  assert.equal(definition.name, "Daily Journal");
  assert.equal(definition.workspace, "/data/home/airi");
  assert.equal(definition.timezone, "America/New_York");
  assert.equal(definition.schedule.kind, "cron");
  assert.equal(definition.schedule.expression, "15 7 * * *");
  assert.equal(definition.model, "openrouter/@preset/mimo-v2-6-pro");
  assert.equal(definition.thinkingLevel, "high");
  assert.equal(definition.enabled, true);
  assert.equal(definition.prompt, "Write the journal.");
});

test("parses a one-off definition with an explicit offset", () => {
  const definition = parseDefinition(`---
name: One shot
at: 2026-11-06T09:00:00-05:00
timezone: America/New_York
workspace: /data/home/airi
---
Do it once.
`, "/tmp/once.md");
  assert.equal(definition.schedule.kind, "once");
  assert.equal(definition.schedule.at, "2026-11-06T14:00:00.000Z");
});

test("rejects a one-off without an offset", () => {
  assert.throws(
    () => parseDefinition(`---
name: One shot
at: 2026-11-06T09:00:00
timezone: UTC
workspace: /tmp
---
Do it once.
`, "/tmp/once.md"),
    /explicit UTC offset/u,
  );
});

test("requires exactly one schedule form", () => {
  const both = valid.replace('schedule: "15 7 * * *"', 'schedule: "15 7 * * *"\nat: 2026-11-06T09:00:00-05:00');
  assert.throws(() => parseDefinition(both, "/tmp/x.md"), /exactly one of schedule/u);
  const neither = valid.replace('schedule: "15 7 * * *"\n', "");
  assert.throws(() => parseDefinition(neither, "/tmp/x.md"), /exactly one of schedule/u);
});

test("rejects unknown keys, missing workspace, bad timezone and empty body", () => {
  assert.throws(() => parseDefinition(valid.replace("thinkingLevel: high", "thinkingLevel: high\nmodelx: nope"), "/tmp/x.md"), /unknown front-matter key/u);
  assert.throws(() => parseDefinition(valid.replace("workspace: /data/home/airi\n", ""), "/tmp/x.md"), /workspace is required/u);
  assert.throws(() => parseDefinition(valid.replace("America/New_York", "Mars/Olympus"), "/tmp/x.md"), /unknown IANA timezone/u);
  assert.throws(() => parseDefinition(valid.replace("Write the journal.", ""), "/tmp/x.md"), /prompt body is empty/u);
});

test("accepts thinking_level, pi-friend-memory's spelling, and rejects both spellings at once", () => {
  const snake = parseDefinition(valid.replace("thinkingLevel: high", "thinking_level: high"), "/tmp/x.md");
  assert.equal(snake.thinkingLevel, "high");
  const both = valid.replace("thinkingLevel: high", "thinkingLevel: high\nthinking_level: low");
  assert.throws(() => parseDefinition(both, "/tmp/x.md"), /not both/u);
});

test("rejects an invalid thinking level and honours enabled: false", () => {
  assert.throws(() => parseDefinition(valid.replace("thinkingLevel: high", "thinkingLevel: extreme"), "/tmp/x.md"), /thinking_level must be one of/u);
  const disabled = parseDefinition(valid.replace("thinkingLevel: high", "thinkingLevel: high\nenabled: false"), "/tmp/x.md");
  assert.equal(disabled.enabled, false);
});

test("single quotes and trailing comments are stripped", () => {
  const text = valid
    .replace('schedule: "15 7 * * *"', "schedule: '15 7 * * *'   # morning")
    .replace("workspace: /data/home/airi", "workspace: /data/home/airi   # the live tree");
  const definition = parseDefinition(text, "/tmp/x.md");
  assert.equal(definition.schedule.expression, "15 7 * * *");
  assert.equal(definition.workspace, "/data/home/airi");
});

test("a broken file does not stop its neighbours", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scheduler-defs-"));
  try {
    await writeFile(join(directory, "good.md"), valid, "utf8");
    await writeFile(join(directory, "bad.md"), "---\nname: Broken\n---\nnothing\n", "utf8");
    await writeFile(join(directory, "notes.txt"), "ignored", "utf8");
    const { definitions, errors } = await loadDefinitions(directory);
    assert.deepEqual(definitions.map((definition) => definition.slug), ["good"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /bad\.md/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a missing directory is empty, not an error", async () => {
  const { definitions, errors } = await loadDefinitions("/nonexistent/airi/automations");
  assert.deepEqual(definitions, []);
  assert.deepEqual(errors, []);
});

test("archive defaults to true and can be turned off in front matter", () => {
  assert.equal(parseDefinition(valid, "/tmp/journal.md").archive, true);
  const optedOut = valid.replace("---\n\nWrite", "archive: false\n---\n\nWrite");
  assert.equal(parseDefinition(optedOut, "/tmp/journal.md").archive, false);
  const bad = valid.replace("---\n\nWrite", "archive: maybe\n---\n\nWrite");
  assert.throws(() => parseDefinition(bad, "/tmp/journal.md"), /archive must be true or false/u);
});

test("host is a comma-separated allowlist and absent means anywhere", () => {
  assert.equal(parseDefinition(valid, "/tmp/journal.md").hosts, undefined);
  const two = valid.replace("---\n\nWrite", "host: val, weiss\n---\n\nWrite");
  assert.deepEqual(parseDefinition(two, "/tmp/journal.md").hosts, ["val", "weiss"]);
});

test("folder is trimmed and bounds its length", () => {
  assert.equal(parseDefinition(valid, "/tmp/journal.md").folder, undefined);
  const withFolder = valid.replace("---\n\nWrite", "folder:  Beats \n---\n\nWrite");
  assert.equal(parseDefinition(withFolder, "/tmp/journal.md").folder, "Beats");
  const empty = valid.replace("---\n\nWrite", "folder: \"  \"\n---\n\nWrite");
  assert.throws(() => parseDefinition(empty, "/tmp/journal.md"), /folder must not be empty/u);
});
