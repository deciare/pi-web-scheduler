/**
 * The tick: read definitions, decide what is due, dispatch it, record it.
 *
 * Everything here is injectable (`now`, `dispatch`, `resolveWorkspace`) so the
 * whole decision surface is testable without a daemon.
 */

import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { matches, occurrenceKey, zonedParts } from "./cron.js";
import { loadDefinitions } from "./definition.js";
import { appendLedger, ledgerLine } from "./ledger.js";
import { readState, writeState } from "./state.js";

const MAX_INITIAL_PROMPT_BYTES = 64 * 1024;

/**
 * The closing block appended to every dispatched prompt unless the definition
 * sets `archive: false`. Archival is a pi-web session tool, not a scheduler
 * rule, so it has to be asked for in words; the definition asks once, here,
 * instead of every task repeating it.
 */
export const ARCHIVE_FOOTER = [
  "## When the run is over",
  "",
  "If nothing needs a person's attention — the artifact is written, committed, and nothing is blocked — call `archive_self` alone and last, so this session leaves the active session list. If something does need attention, do not archive: start your final message with one line naming it, and leave the session open.",
].join("\n");

/** The message a dispatched session opens with. Attribution first, instructions second. */
export function dispatchPrompt(definition, { occurrence, trigger }) {
  const lines = [
    "This conversation was dispatched by the Airi file scheduler.",
    `Task: ${definition.slug} ("${definition.name}"); occurrence: ${occurrence}; trigger: ${trigger}.`,
    `Definition: ${definition.file}`,
    `Workspace: ${definition.workspace}`,
    "",
    "Task instructions:",
    definition.prompt,
  ];
  if (definition.archive !== false) {
    lines.push("", ARCHIVE_FOOTER);
  }
  return lines.join("\n");
}

export function createScheduler(options) {
  const {
    directory,
    statePath,
    ledgerPath,
    requestsDirectory,
    now = () => new Date(),
    log = () => {},
    resolveWorkspace,
    dispatch,
  } = options;

  const inFlight = new Set();
  const pending = new Set();
  const reportedDefinitionErrors = new Map();
  const workspaceCache = new Map();
  let running = false;

  async function resolveCached(path) {
    const cached = workspaceCache.get(path);
    if (cached !== undefined) return cached;
    const selection = await resolveWorkspace(path);
    workspaceCache.set(path, selection);
    return selection;
  }

  async function record(definition, occurrence, trigger, status, { sessionId, note } = {}) {
    await appendLedger(
      ledgerPath,
      ledgerLine({
        instant: now(),
        timeZone: definition.timezone,
        slug: definition.slug,
        trigger,
        occurrence,
        status,
        sessionId,
        note,
      }),
    );
  }

  async function launch(definition, occurrence, trigger) {
    if (inFlight.has(definition.slug)) {
      await record(definition, occurrence, trigger, "skipped", { note: "previous dispatch still in flight" });
      return;
    }
    let prompt;
    let selection;
    try {
      selection = await resolveCached(definition.workspace);
      prompt = dispatchPrompt(definition, { occurrence, trigger });
      if (Buffer.byteLength(prompt, "utf8") > MAX_INITIAL_PROMPT_BYTES) {
        throw new Error("dispatch prompt exceeds the host's 64 KiB limit");
      }
    } catch (error) {
      await record(definition, occurrence, trigger, "failed", { note: error instanceof Error ? error.message : String(error) });
      return;
    }

    inFlight.add(definition.slug);
    try {
      const run = await dispatch({
        projectId: selection.projectId,
        workspaceId: selection.workspaceId,
        prompt,
        model: definition.model,
        thinkingLevel: definition.thinkingLevel,
      });
      await record(definition, occurrence, trigger, "dispatched", { sessionId: run.sessionId });
      const completion = Promise.resolve(run.completion)
        .then((result) => {
          const status = result?.status === "completed" ? "completed" : result?.status === "cancelled" ? "cancelled" : "failed";
          return record(definition, occurrence, trigger, status, {
            sessionId: run.sessionId,
            note: status === "failed" ? result?.error : undefined,
          });
        })
        .catch((error) => record(definition, occurrence, trigger, "failed", {
          sessionId: run.sessionId,
          note: error instanceof Error ? error.message : String(error),
        }));
      pending.add(completion);
      void completion.finally(() => pending.delete(completion));
      return { sessionId: run.sessionId };
    } catch (error) {
      await record(definition, occurrence, trigger, "failed", {
        note: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    } finally {
      inFlight.delete(definition.slug);
    }
  }

  async function processRequests(definitions) {
    let names;
    try {
      names = await readdir(requestsDirectory);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const launched = [];
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      const file = join(requestsDirectory, name);
      let request;
      try {
        request = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        log("warn", `ignoring unreadable dispatch request ${name}: ${error instanceof Error ? error.message : String(error)}`);
        await rm(file, { force: true });
        continue;
      }
      const definition = definitions.find((candidate) => candidate.slug === request?.slug);
      if (definition === undefined) {
        log("warn", `dispatch request ${name} names an unknown task: ${String(request?.slug)}`);
        await rm(file, { force: true });
        continue;
      }
      const occurrence = `manual-${new Date(now()).toISOString()}`;
      const result = await launch(definition, occurrence, "manual");
      await rm(file, { force: true });
      launched.push({ definition, result });
    }
    return launched;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const { definitions, errors } = await loadDefinitions(directory);

      // Definition errors are logged once per change, not once per tick.
      const seen = new Set();
      for (const error of errors) {
        seen.add(error.file);
        if (reportedDefinitionErrors.get(error.file) !== error.message) {
          reportedDefinitionErrors.set(error.file, error.message);
          log("warn", error.message);
          await appendLedger(
            ledgerPath,
            ledgerLine({
              instant: now(),
              timeZone: "UTC",
              slug: error.file.split("/").at(-1) ?? "unknown",
              trigger: "definition",
              occurrence: "-",
              status: "error",
              note: error.message,
            }),
          );
        }
      }
      for (const file of [...reportedDefinitionErrors.keys()]) {
        if (!seen.has(file)) reportedDefinitionErrors.delete(file);
      }

      const { state, warning } = await readState(statePath);
      if (warning !== undefined) log("warn", warning);

      const launched = await processRequests(definitions);
      for (const { definition, result } of launched) {
        if (result === undefined) continue;
        state.tasks[definition.slug] = {
          ...(state.tasks[definition.slug] ?? {}),
          lastSessionId: result.sessionId,
          lastRunAt: new Date(now()).toISOString(),
          lastStatus: "dispatched",
        };
      }
      if (launched.length > 0) await writeState(statePath, state);

      const instant = new Date(now());
      for (const definition of definitions) {
        if (!definition.enabled) continue;
        const previous = state.tasks[definition.slug] ?? {};
        let dueKey;
        if (definition.schedule.kind === "cron") {
          const parts = zonedParts(instant, definition.timezone);
          if (!matches(definition.schedule.cron, parts)) continue;
          const key = occurrenceKey(parts);
          if (previous.lastOccurrence === key) continue;
          dueKey = key;
        } else {
          if (Date.parse(definition.schedule.at) > instant.getTime()) continue;
          if (previous.lastOccurrence === definition.schedule.at) continue;
          dueKey = definition.schedule.at;
        }
        // Claim the occurrence before awaiting, so a slow dispatch cannot double-fire.
        state.tasks[definition.slug] = { ...previous, lastOccurrence: dueKey, lastTrigger: "scheduled" };
        await writeState(statePath, state);
        const result = await launch(definition, dueKey, "scheduled");
        if (result !== undefined) {
          state.tasks[definition.slug] = {
            ...state.tasks[definition.slug],
            lastSessionId: result.sessionId,
            lastRunAt: new Date(now()).toISOString(),
            lastStatus: "dispatched",
          };
          await writeState(statePath, state);
        }
      }
    } catch (error) {
      log("error", `scheduler tick failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  return {
    tick,
    /** Wait for in-flight initial runs to settle, then return. */
    async drain() {
      await Promise.allSettled([...pending]);
    },
    invalidateWorkspaces() {
      workspaceCache.clear();
    },
  };
}
