/**
 * PI WEB server entry: an always-on tick inside the session daemon.
 *
 * It owns no database. Definitions are Markdown files, state is one JSON file,
 * the ledger is append-only text, and dispatch is the host's public
 * `pi-sessions` capability. Deleting the state file costs at most one repeated
 * occurrence; deleting the definitions is the only way to lose a task, and those
 * are ordinary files under git.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createScheduler } from "./src/scheduler.js";
import { createNavigation } from "./src/navigation.js";
import { loadDefinitions } from "./src/definition.js";
import { createAutomationsApi } from "./src/automations.js";
import { createPeer } from "./src/peer.js";

const TICK_MS = 15_000;

// Capabilities are matched by (pluginId, id, version), so the descriptors can be
// declared here; `parse` validates the shape this plugin actually relies on.
const CATALOG = Object.freeze({
  pluginId: "pi-web.host",
  id: "catalog",
  version: 1,
  parse(value) {
    if (value === null || typeof value !== "object" || value.version !== 1) {
      throw new Error("catalog capability v1 is unavailable");
    }
    if (typeof value.projects?.list !== "function" || typeof value.workspaces?.list !== "function") {
      throw new Error("catalog capability is missing projects or workspaces");
    }
    if (typeof value.sessions?.list !== "function") {
      throw new Error("catalog capability is missing sessions");
    }
    return value;
  },
});

const PI_SESSIONS = Object.freeze({
  pluginId: "pi-web.host",
  id: "pi-sessions",
  version: 1,
  parse(value) {
    if (value === null || typeof value !== "object" || value.version !== 1) {
      throw new Error("pi-sessions capability v1 is unavailable");
    }
    if (typeof value.run !== "function") throw new Error("pi-sessions capability is missing run()");
    return value;
  },
});

/** Is any session, anywhere, in the middle of a turn? */
async function anySessionBusy(catalog) {
  for (const project of await catalog.projects.list()) {
    for (const workspace of await catalog.workspaces.list(project.id)) {
      const sessions = await catalog.sessions.list({ projectId: project.id, workspaceId: workspace.id });
      if (sessions.some((session) => session.runtime === "busy")) return true;
    }
  }
  return false;
}

/** Resolve an absolute workspace path to the opaque project/workspace ids dispatch needs. */
function workspaceResolver(catalog) {
  return async (path) => {
    const wanted = resolve(path);
    const projects = await catalog.projects.list();
    for (const project of projects) {
      const workspaces = await catalog.workspaces.list(project.id);
      for (const workspace of workspaces) {
        if (resolve(workspace.path) === wanted) return { projectId: project.id, workspaceId: workspace.id };
      }
    }
    throw new Error(`no registered workspace at ${wanted}`);
  };
}

const plugin = {
  apiVersion: 5,
  name: "Airi file scheduler",
  requires: [CATALOG, PI_SESSIONS],
  activate(context) {
    const directory = resolve(
      typeof context.settings.directory === "string" && context.settings.directory !== ""
        ? context.settings.directory
        : join(homedir(), "airi", "automations"),
    );
    // Machine-owned files live in one subdirectory so that every *.md in the
    // definitions directory is a task and nothing else.
    const stateDirectory = join(directory, ".state");
    const log = (level, message) => {
      const write = context.logger[level] ?? context.logger.info;
      write.call(context.logger, message);
    };

    let scheduler;
    let timer;
    let started = false;
    const quiesce = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    context.lifetimeSignal.addEventListener("abort", quiesce, { once: true });

    // The panel's reads and edits go through the same files the tick reads, so
    // a change is live on the next tick and nothing has to be reloaded.
    const automations = createAutomationsApi({
      directory,
      requestsDirectory: join(stateDirectory, "requests"),
      ledgerPath: join(stateDirectory, "ledger.md"),
      hostIdentity: process.env.HOST_IDENTITY,
    });

    return {
      peer: createPeer(automations),
      start({ capabilities }) {
        if (started) return;
        const catalog = capabilities.resolve(CATALOG);
        const sessions = capabilities.resolve(PI_SESSIONS);
        // Folder filing talks to the daemon's own navigation route, which exists
        // only on a pi-web carrying the house folder patches. No URL, no feature;
        // a 404 leaves it quietly off.
        const daemonUrl = typeof process.env["PI_WEB_SESSIOND_URL"] === "string" ? process.env["PI_WEB_SESSIOND_URL"] : "";
        const navigation = daemonUrl === "" ? undefined : createNavigation({ baseUrl: daemonUrl, log });
        scheduler = createScheduler({
          directory,
          statePath: join(stateDirectory, "state.json"),
          ledgerPath: join(stateDirectory, "ledger.md"),
          requestsDirectory: join(stateDirectory, "requests"),
          log,
          resolveWorkspace: workspaceResolver(catalog),
          dispatch: (input) => sessions.run(input),
          isBusy: () => anySessionBusy(catalog),
          placeIntoFolder: navigation === undefined ? undefined : (sessionId, folder) => navigation.place(sessionId, folder),
        });
        timer = setInterval(() => {
          void scheduler.tick();
        }, TICK_MS);
        timer.unref?.();
        void scheduler.tick();
        started = true;
        log("info", `airi-scheduler watching ${directory}`);
      },
      async dispose() {
        quiesce();
        context.lifetimeSignal.removeEventListener("abort", quiesce);
        await scheduler?.drain();
      },
      async health() {
        if (!started) return { status: "degraded", message: "scheduler has not started" };
        try {
          const { definitions, errors } = await loadDefinitions(directory);
          if (errors.length > 0) {
            // A rejected definition is a task that has silently stopped running.
            // The ledger has the detail; this is the part someone will see.
            return {
              status: "degraded",
              message: `${String(errors.length)} definition(s) rejected — ${errors[0].message}`,
            };
          }
          return { status: "healthy", message: `watching ${directory}: ${String(definitions.length)} task(s)` };
        } catch (error) {
          return { status: "degraded", message: `cannot read ${directory}: ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    };
  },
};

export default plugin;
