import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin from "../server-plugin.js";

// The state files are per host, so a test that reads one has to know which host
// it is pretending to be rather than inheriting the machine's identity.
const HOST = "testhost";

function useTestHost() {
  const previous = process.env.HOST_IDENTITY;
  process.env.HOST_IDENTITY = HOST;
  return () => {
    if (previous === undefined) delete process.env.HOST_IDENTITY;
    else process.env.HOST_IDENTITY = previous;
  };
}

const ledgerPath = (directory) => join(directory, ".state", `ledger.${HOST}.md`);

test("activation wires definitions, the catalog and the pi-sessions capability", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-plugin-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  const at = new Date(Date.now() - 1000).toISOString();
  await writeFile(
    join(directory, "smoke.md"),
    `---\nname: Smoke\nat: ${at}\ntimezone: UTC\nworkspace: ${root}\n---\nSay hello.\n`,
    "utf8",
  );

  const dispatches = [];
  const abort = new AbortController();
  const context = {
    settings: { directory },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    lifetimeSignal: abort.signal,
  };
  const capabilities = {
    resolve(capability) {
      if (capability.id === "catalog") {
        return {
          version: 1,
          projects: { list: async () => [{ id: "project-1" }] },
          workspaces: { list: async (projectId) => [{ id: `workspace-${projectId}`, path: root }] },
          sessions: { list: async () => [] },
        };
      }
      if (capability.id === "pi-sessions") {
        return {
          version: 1,
          run: async (input) => {
            dispatches.push(input);
            return { sessionId: "session-1", completion: Promise.resolve({ status: "completed" }) };
          },
        };
      }
      throw new Error(`unexpected capability ${capability.id}`);
    },
  };

  const restoreHost = useTestHost();
  const activation = plugin.activate(context);
  try {
    await activation.start({ capabilities });
    // The first tick is fire-and-forget; wait for the dispatch it produces.
    for (let attempt = 0; attempt < 50 && dispatches.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].projectId, "project-1");
    assert.equal(dispatches[0].workspaceId, "workspace-project-1");
    assert.match(dispatches[0].prompt, /Say hello\./u);
    // The ledger line is written after dispatch() resolves, so poll for it
    // rather than racing the write.
    let ledger = "";
    for (let attempt = 0; attempt < 50 && !/smoke \| scheduled/u.test(ledger); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ledger = await readFile(ledgerPath(directory), "utf8").catch(() => "");
    }
    assert.match(ledger, /smoke \| scheduled/u);
  } finally {
    await activation.dispose();
    restoreHost();
    await rm(root, { recursive: true, force: true });
  }
});

test("activation refuses an unknown workspace path without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-plugin-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "elsewhere.md"),
    `---\nname: Elsewhere\nat: ${new Date(Date.now() - 1000).toISOString()}\ntimezone: UTC\nworkspace: /nonexistent/place\n---\nSay hello.\n`,
    "utf8",
  );
  const abort = new AbortController();
  const context = { settings: { directory }, logger: { debug() {}, info() {}, warn() {}, error() {} }, lifetimeSignal: abort.signal };
  const restoreHost = useTestHost();
  const activation = plugin.activate(context);
  try {
    await activation.start({
      capabilities: {
        resolve: (capability) =>
          capability.id === "catalog"
            ? { version: 1, projects: { list: async () => [] }, workspaces: { list: async () => [] } }
            : { version: 1, run: async () => ({ sessionId: "x", completion: Promise.resolve({ status: "completed" }) }) },
      },
    });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ledger = await readFile(ledgerPath(directory), "utf8").catch(() => "");
      if (ledger.includes("no registered workspace")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("the ledger never recorded the unresolvable workspace");
  } finally {
    await activation.dispose();
    restoreHost();
    await rm(root, { recursive: true, force: true });
  }
});

test("health reports whether folder filing is on", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-plugin-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "smoke.md"),
    `---\nname: Smoke\nat: 2026-01-01T00:00:00Z\ntimezone: UTC\nworkspace: ${root}\nfolder: Continuity\n---\nSay hello.\n`,
    "utf8",
  );
  const abort = new AbortController();
  const context = { settings: { directory }, logger: { debug() {}, info() {}, warn() {}, error() {} }, lifetimeSignal: abort.signal };
  const restoreHost = useTestHost();
  const previousUrl = process.env.PI_WEB_SESSIOND_URL;
  delete process.env.PI_WEB_SESSIOND_URL;
  const activation = plugin.activate(context);
  try {
    assert.equal((await activation.health()).status, "degraded");
    await activation.start({
      capabilities: {
        resolve: (capability) =>
          capability.id === "catalog"
            ? { version: 1, projects: { list: async () => [] }, workspaces: { list: async () => [] }, sessions: { list: async () => [] } }
            : { version: 1, run: async () => ({ sessionId: "x", completion: Promise.resolve({ status: "completed" }) }) },
      },
    });
    const health = await activation.health();
    assert.equal(health.status, "healthy");
    // Silence was the bug: a task with `folder:` looked configured and behaved
    // unfiled, and nothing said why.
    assert.match(health.message, /folder filing off \(no PI_WEB_SESSIOND_URL\)/u);
  } finally {
    await activation.dispose();
    if (previousUrl !== undefined) process.env.PI_WEB_SESSIOND_URL = previousUrl;
    restoreHost();
    // The first tick is fire-and-forget: it can still be writing state.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test("the panel's peer reads and edits the same files the tick reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-plugin-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  const at = new Date(Date.now() + 60_000).toISOString();
  await writeFile(
    join(directory, "panel.md"),
    `---\nname: Panel\nat: ${at}\ntimezone: UTC\nworkspace: ${root}\n---\nSay hello.\n`,
    "utf8",
  );
  const abort = new AbortController();
  const context = { settings: { directory }, logger: { debug() {}, info() {}, warn() {}, error() {} }, lifetimeSignal: abort.signal };
  const restoreHost = useTestHost();
  const activation = plugin.activate(context);
  try {
    const listed = await activation.peer.request({ operation: "automations.list", input: {} });
    assert.equal(listed.ok, true);
    assert.equal(listed.data.automations.length, 1);
    assert.equal(listed.data.automations[0].next.status, "scheduled");

    // Dispatched as a real run: the next tick consumes the request the panel dropped.
    const queued = await activation.peer.request({ operation: "automations.run", input: { slug: "panel" } });
    assert.equal(queued.ok, true);

    const disabled = await activation.peer.request({
      operation: "automations.enabled",
      input: { slug: "panel", enabled: false },
    });
    assert.equal(disabled.ok, true);
    assert.match(await readFile(join(directory, "panel.md"), "utf8"), /enabled: false/u);
  } finally {
    await activation.dispose();
    restoreHost();
    await rm(root, { recursive: true, force: true });
  }
});

test("health reports rejected definitions instead of pretending to be fine", async () => {
  const root = await mkdtemp(join(tmpdir(), "scheduler-health-"));
  const directory = join(root, "automations");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "good.md"),
    `---\nname: Good\nat: ${new Date(Date.now() + 86_400_000).toISOString()}\ntimezone: UTC\nworkspace: ${root}\n---\nSay hello.\n`,
    "utf8",
  );
  const abort = new AbortController();
  const context = {
    settings: { directory },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    lifetimeSignal: abort.signal,
  };
  const capabilities = {
    resolve(capability) {
      if (capability.id === "catalog") {
        return {
          version: 1,
          projects: { list: async () => [] },
          workspaces: { list: async () => [] },
          sessions: { list: async () => [] },
        };
      }
      if (capability.id === "pi-sessions") return { version: 1, run: async () => ({ sessionId: "s", completion: Promise.resolve({ status: "completed" }) }) };
      throw new Error(`unexpected capability ${capability.id}`);
    },
  };
  const restoreHost = useTestHost();
  const activation = plugin.activate(context);
  try {
    await activation.start({ capabilities });
    assert.equal((await activation.health()).status, "healthy");
    await writeFile(
      join(directory, "bad.md"),
      `---\nname: Bad\nat: ${new Date(Date.now() + 86_400_000).toISOString()}\ntimezone: UTC\nworkspace: ${root}\nnonsense: 1\n---\nSay hello.\n`,
      "utf8",
    );
    const degraded = await activation.health();
    assert.equal(degraded.status, "degraded");
    assert.match(degraded.message, /1 definition\(s\) rejected/u);
    await writeFile(join(directory, "bad.md"), "", "utf8");
  } finally {
    await activation.dispose();
    restoreHost();
    await rm(root, { recursive: true, force: true });
  }
});
