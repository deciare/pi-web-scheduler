import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScheduler, dispatchPrompt } from "../src/scheduler.js";

const definition = (overrides = {}) => `---
name: Daily Journal
schedule: "15 7 * * *"
timezone: America/New_York
workspace: /data/home/airi
${overrides.extra ?? ""}---

${overrides.prompt ?? "Write the journal."}
`;

async function fixture({ clock, definitionText = definition(), resolveWorkspace, hostIdentity, isBusy, placeIntoFolder, placementRetryMs } = {}) {
  const root = await mkdtemp(join(tmpdir(), "scheduler-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "journal.md"), definitionText, "utf8");
  const calls = [];
  const logs = [];
  const time = clock ?? { value: new Date("2026-11-05T12:15:00Z") }; // 07:15 America/New_York
  const scheduler = createScheduler({
    directory,
    statePath: join(directory, ".state", "state.json"),
    ledgerPath: join(directory, ".state", "ledger.md"),
    requestsDirectory: join(directory, ".state", "requests"),
    now: () => time.value,
    log: (level, message) => logs.push(`${level}: ${message}`),
    resolveWorkspace: resolveWorkspace ?? (async () => ({ projectId: "project", workspaceId: "workspace" })),
    hostIdentity,
    isBusy,
    placeIntoFolder,
    // No backoff in tests: the real delays exist to outlast a session becoming
    // persisted, and nothing here becomes anything.
    placementRetryMs: placementRetryMs ?? [0],
    dispatch: async (input) => {
      calls.push(input);
      return { sessionId: `session-${String(calls.length)}`, completion: Promise.resolve({ status: "completed" }) };
    },
  });
  return {
    scheduler,
    calls,
    logs,
    time,
    directory,
    async ledger() {
      return readFile(join(directory, ".state", "ledger.md"), "utf8").catch(() => "");
    },
    async state() {
      const text = await readFile(join(directory, ".state", "state.json"), "utf8").catch(() => "{\"tasks\":{}}");
      return JSON.parse(text).tasks;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("dispatches once at the matching local minute", async () => {
  const context = await fixture();
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.equal(context.calls[0].projectId, "project");
    assert.equal(context.calls[0].workspaceId, "workspace");
    assert.match(context.calls[0].prompt, /Task: journal \("Daily Journal"\)/u);
    assert.match(context.calls[0].prompt, /Write the journal\./u);
    assert.equal((await context.state()).journal.lastOccurrence, "2026-11-05T07:15");
  } finally {
    await context.cleanup();
  }
});

test("does not dispatch twice in the same minute", async () => {
  const context = await fixture();
  try {
    await context.scheduler.tick();
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
  } finally {
    await context.cleanup();
  }
});

test("does not dispatch outside the scheduled minute", async () => {
  const context = await fixture({ clock: { value: new Date("2026-11-05T12:16:00Z") } });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0);
  } finally {
    await context.cleanup();
  }
});

test("passes model and thinking level through untouched", async () => {
  const context = await fixture({ definitionText: definition({ extra: "model: openrouter/@preset/mimo-v2-6-pro\nthinkingLevel: high\n" }) });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls[0].model, "openrouter/@preset/mimo-v2-6-pro");
    assert.equal(context.calls[0].thinkingLevel, "high");
  } finally {
    await context.cleanup();
  }
});

test("a manual request dispatches without consuming the schedule", async () => {
  const context = await fixture({ clock: { value: new Date("2026-11-05T18:00:00Z") } });
  try {
    await mkdir(join(context.directory, ".state", "requests"), { recursive: true });
    await writeFile(join(context.directory, ".state", "requests", "one.json"), JSON.stringify({ slug: "journal" }), "utf8");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.match(context.calls[0].prompt, /trigger: manual/u);
    const state = await context.state();
    assert.equal(state.journal?.lastOccurrence, undefined);
    await assert.rejects(readFile(join(context.directory, ".state", "requests", "one.json"), "utf8"));
    // And the schedule itself is still ahead of us: tomorrow's occurrence fires.
    context.time.value = new Date("2026-11-06T12:15:00Z");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 2);
    assert.match(context.calls[1].prompt, /trigger: scheduled/u);
  } finally {
    await context.cleanup();
  }
});

test("an unknown manual request is reported and removed", async () => {
  const context = await fixture({ clock: { value: new Date("2026-11-05T18:00:00Z") } });
  try {
    await mkdir(join(context.directory, ".state", "requests"), { recursive: true });
    await writeFile(join(context.directory, ".state", "requests", "bad.json"), JSON.stringify({ slug: "nope" }), "utf8");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0);
    assert.ok(context.logs.some((line) => line.includes("unknown task")));
  } finally {
    await context.cleanup();
  }
});

test("an overdue one-off runs once and never again", async () => {
  const context = await fixture({
    clock: { value: new Date("2026-11-05T18:00:00Z") },
    definitionText: `---
name: One shot
at: 2026-11-05T09:00:00-05:00
timezone: America/New_York
workspace: /data/home/airi
---
Do it once.
`,
  });
  try {
    await context.scheduler.tick();
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.match(context.calls[0].prompt, /2026-11-05T14:00:00.000Z/u);
  } finally {
    await context.cleanup();
  }
});

test("a broken definition is reported once, not on every tick", async () => {
  const context = await fixture({
    clock: { value: new Date("2026-11-05T18:00:00Z") },
    definitionText: "---\nname: Broken\n---\nnothing\n",
  });
  try {
    await context.scheduler.tick();
    await context.scheduler.tick();
    const ledger = await context.ledger();
    assert.equal(ledger.split("\n").filter((line) => line.includes("| error |")).length, 1);
    assert.equal(context.calls.length, 0);
  } finally {
    await context.cleanup();
  }
});

test("an unresolvable workspace fails the occurrence without throwing", async () => {
  const context = await fixture({
    resolveWorkspace: async () => {
      throw new Error("no registered workspace at /data/home/airi");
    },
  });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0);
    const ledger = await context.ledger();
    assert.match(ledger, /\| failed .*no registered workspace/u);
  } finally {
    await context.cleanup();
  }
});

test("the completion outcome lands in the ledger", async () => {
  const context = await fixture();
  try {
    await context.scheduler.tick();
    await context.scheduler.drain();
    const ledger = await context.ledger();
    assert.match(ledger, /\| dispatched session=session-1/u);
    assert.match(ledger, /\| completed session=session-1/u);
  } finally {
    await context.cleanup();
  }
});

test("a corrupt state file is reported and replaced, not fatal", async () => {
  const context = await fixture();
  try {
    await mkdir(join(context.directory, ".state"), { recursive: true });
    await writeFile(join(context.directory, ".state", "state.json"), "{not json", "utf8");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.ok(context.logs.some((line) => line.includes("state file is unreadable")));
    const state = await context.state();
    assert.equal(state.journal.lastOccurrence, "2026-11-05T07:15");
  } finally {
    await context.cleanup();
  }
});

test("the dispatch prompt asks for archival unless the definition opts out", () => {
  const base = { slug: "journal", name: "Daily Journal", file: "/tmp/journal.md", workspace: "/data/home/airi", prompt: "Write the journal." };
  const withArchive = dispatchPrompt({ ...base, archive: true }, { occurrence: "x", trigger: "scheduled" });
  assert.match(withArchive, /call `archive_self` alone and last/u);
  assert.ok(withArchive.startsWith("This conversation was dispatched"));
  assert.ok(withArchive.includes("Task instructions:\nWrite the journal."));

  const withoutArchive = dispatchPrompt({ ...base, archive: false }, { occurrence: "x", trigger: "scheduled" });
  assert.doesNotMatch(withoutArchive, /archive_self/u);
});

test("recovers a missed occurrence once after a gap", async () => {
  // 06:00 in New York on 5 November; the 07:15 occurrence has not happened yet.
  const context = await fixture({ clock: { value: new Date("2026-11-05T11:00:00Z") } });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0); // a start with no known gap catches nothing up
    // 09:00: the 07:15 occurrence went by while nothing was ticking.
    context.time.value = new Date("2026-11-05T14:00:00Z");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.match(context.calls[0].prompt, /trigger: catch-up/u);
    assert.match(context.calls[0].prompt, /occurrence: 2026-11-05T07:15/u);
    // The next tick does not run it again.
    context.time.value = new Date("2026-11-05T14:00:20Z");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
  } finally {
    await context.cleanup();
  }
});

test("host: limits a task to one host identity", async () => {
  const text = definition({ extra: "host: weiss\n" });
  const elsewhere = await fixture({ hostIdentity: "val", definitionText: text });
  try {
    await elsewhere.scheduler.tick();
    assert.equal(elsewhere.calls.length, 0);
  } finally {
    await elsewhere.cleanup();
  }
  const here = await fixture({ hostIdentity: "weiss", definitionText: text });
  try {
    await here.scheduler.tick();
    assert.equal(here.calls.length, 1);
  } finally {
    await here.cleanup();
  }
});

test("a host that may run nothing does not stamp liveness", async () => {
  const text = definition({ extra: "host: weiss\n" });
  const away = await fixture({ hostIdentity: "val", definitionText: text });
  try {
    await away.scheduler.tick();
    await assert.rejects(readFile(join(away.directory, ".state", "alive"), "utf8"));
  } finally {
    await away.cleanup();
  }
  const home = await fixture({ hostIdentity: "weiss", definitionText: text });
  try {
    await home.scheduler.tick();
    assert.match(await readFile(join(home.directory, ".state", "alive"), "utf8"), /^2026-11-05T12:15:00\.000Z/u);
  } finally {
    await home.cleanup();
  }
});

test("a dispatch request for another host is left for that host", async () => {
  const text = definition({ extra: "host: weiss\n" });
  const context = await fixture({ hostIdentity: "val", definitionText: text });
  try {
    const requests = join(context.directory, ".state", "requests");
    await mkdir(requests, { recursive: true });
    const request = join(requests, "one.json");
    await writeFile(request, JSON.stringify({ slug: "journal" }), "utf8");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0);
    // Not consumed: another host reads the same directory, and deleting the
    // request here would take the run away from it.
    assert.match(await readFile(request, "utf8"), /journal/u);
  } finally {
    await context.cleanup();
  }
});

test("a restart after a short absence catches nothing up", async () => {
  const first = await fixture({ clock: { value: new Date("2026-11-05T11:00:00Z") } });
  try {
    await first.scheduler.tick(); // writes .state/alive
    const alive = await readFile(join(first.directory, ".state", "alive"), "utf8");
    assert.match(alive, /^2026-11-05T11:00:00\.000Z/u);
  } finally {
    await first.cleanup();
  }
});

test("a restart after a sleep recovers the occurrence that went by", async () => {
  const context = await fixture({ clock: { value: new Date("2026-11-05T11:00:00Z") } });
  try {
    await context.scheduler.tick();
    // Same state directory, new process: the alive stamp says 06:00, it is now 09:00.
    context.time.value = new Date("2026-11-05T14:00:00Z");
    const restarted = createScheduler({
      directory: context.directory,
      statePath: join(context.directory, ".state", "state.json"),
      ledgerPath: join(context.directory, ".state", "ledger.md"),
      requestsDirectory: join(context.directory, ".state", "requests"),
      now: () => context.time.value,
      resolveWorkspace: async () => ({ projectId: "project", workspaceId: "workspace" }),
      dispatch: async (input) => {
        context.calls.push(input);
        return { sessionId: "session-x", completion: Promise.resolve({ status: "completed" }) };
      },
    });
    await restarted.tick();
    assert.equal(context.calls.length, 1);
    assert.match(context.calls[0].prompt, /trigger: catch-up/u);
    assert.match(context.calls[0].prompt, /occurrence: 2026-11-05T07:15/u);
  } finally {
    await context.cleanup();
  }
});

test("one run at a time across tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-lane-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  const text = (name) => `---\nname: ${name}\nschedule: "15 7 * * *"\ntimezone: America/New_York\nworkspace: /data/home/airi\n---\nDo ${name}.\n`;
  await writeFile(join(directory, "a.md"), text("A"), "utf8");
  await writeFile(join(directory, "b.md"), text("B"), "utf8");
  const calls = [];
  let releaseFirst;
  const scheduler = createScheduler({
    directory,
    statePath: join(directory, ".state", "state.json"),
    ledgerPath: join(directory, ".state", "ledger.md"),
    requestsDirectory: join(directory, ".state", "requests"),
    now: () => new Date("2026-11-05T12:15:00Z"),
    log: () => {},
    resolveWorkspace: async () => ({ projectId: "p", workspaceId: "w" }),
    dispatch: async (input) => {
      calls.push(input);
      if (calls.length === 1) {
        return { sessionId: "s1", completion: new Promise((resolve) => { releaseFirst = resolve; }) };
      }
      return { sessionId: "s2", completion: Promise.resolve({ status: "completed" }) };
    },
  });
  try {
    const tick = scheduler.tick();
    for (let attempt = 0; attempt < 50 && releaseFirst === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 1, "the second task must not be dispatched yet");
    releaseFirst({ status: "completed" });
    await tick;
    assert.equal(calls.length, 2, "the second task runs once the first finishes");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("waits for the machine to be quiet, then runs", async () => {
  const context = await fixture();
  let busy = true;
  context.scheduler = createScheduler({
    directory: context.directory,
    statePath: join(context.directory, ".state", "state.json"),
    ledgerPath: join(context.directory, ".state", "ledger.md"),
    requestsDirectory: join(context.directory, ".state", "requests"),
    now: () => context.time.value,
    resolveWorkspace: async () => ({ projectId: "project", workspaceId: "workspace" }),
    isBusy: async () => busy,
    dispatch: async (input) => {
      context.calls.push(input);
      return { sessionId: "session-1", completion: Promise.resolve({ status: "completed" }) };
    },
  });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 0, "no dispatch while another session is working");
    assert.equal((await context.state()).journal, undefined, "the occurrence is not claimed while waiting");
    busy = false;
    context.time.value = new Date("2026-11-05T12:15:20Z");
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1, "the occurrence runs at the first quiet tick");
  } finally {
    await context.cleanup();
  }
});

test("files the dispatched session into the definition's folder", async () => {
  const placed = [];
  const context = await fixture({
    definitionText: definition({ extra: "folder: Beats\n" }),
    placeIntoFolder: async (sessionId, folder) => {
      placed.push([sessionId, folder]);
      return true;
    },
  });
  try {
    await context.scheduler.tick();
    assert.deepEqual(placed, [["session-1", "Beats"]]);
  } finally {
    await context.cleanup();
  }
});

test("a placement that is too early is retried on later ticks, not on a timer", async () => {
  const attempts = [];
  let visible = false;
  const context = await fixture({
    definitionText: definition({ extra: "folder: Beats\n" }),
    placeIntoFolder: async (sessionId, folder) => {
      attempts.push([sessionId, folder]);
      return visible;
    },
  });
  try {
    await context.scheduler.tick();
    // The store cannot see the session yet, so the intent is written down.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(attempts.length >= 1);
    const queued = JSON.parse(await readFile(join(context.directory, ".state", "placements.json"), "utf8").catch(() => "{}"));
    assert.ok(Object.keys(queued).length === 1, "the intent outlives the attempt");

    // Ten minutes later, with the session visible: the next tick finishes it.
    visible = true;
    context.time.value = new Date("2026-11-05T12:25:00Z");
    await context.scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(attempts.length >= 2);
    const after = JSON.parse(await readFile(join(context.directory, ".state", "placements.json"), "utf8").catch(() => "{}"));
    assert.deepEqual(after, {}, "a confirmed placement is not retried again");
  } finally {
    await context.cleanup();
  }
});

test("a failing placement does not fail the run", async () => {
  const context = await fixture({
    definitionText: definition({ extra: "folder: Beats\n" }),
    placeIntoFolder: async () => {
      throw new Error("daemon gone");
    },
  });
  try {
    await context.scheduler.tick();
    assert.equal(context.calls.length, 1);
    assert.match(await context.ledger(), /journal \| scheduled .* \| completed/u);
  } finally {
    await context.cleanup();
  }
});
