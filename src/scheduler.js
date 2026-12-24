/**
 * The tick: read definitions, decide what is due, dispatch it, record it.
 *
 * Everything here is injectable (`now`, `dispatch`, `resolveWorkspace`) so the
 * whole decision surface is testable without a daemon.
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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

/** How far back a missed occurrence may be recovered, in milliseconds. */
export const MAX_CATCHUP_MS = 26 * 60 * 60 * 1000;

/**
 * How long one run may hold the single lane before a waiting run goes ahead
 * anyway. A journal can legitimately take ten minutes; half an hour means the
 * session is stuck, and a scheduler that never runs again because of one wedged
 * session is worse than two runs overlapping.
 */
/**
 * How long an unconfirmed placement is worth retrying: ten minutes.
 *
 * The wait is only ever for a session to be registered as hosted, which takes
 * seconds and would take a minute on a badly loaded host. Ten minutes is forty
 * ticks — far more than that window — while still surviving a short restart, and
 * it stops a session that will never resolve from being retried all day.
 */
export const PLACEMENT_EXPIRE_MS = 10 * 60 * 1000;

export const LANE_STALE_MS = 30 * 60 * 1000;

/**
 * How long a due run may wait for the machine to be quiet before it goes ahead
 * anyway. A run that is genuinely working for an hour is not a reason to stop
 * running automations for an hour.
 */
export const BUSY_WAIT_MS = 30 * 60 * 1000;

/**
 * The latest occurrence at or before `instant`, looking back at most `boundMs`.
 * Used for catch-up: a run missed while the machine slept is dispatched once,
 * under the occurrence it belonged to, not once per skipped occurrence.
 */
export function latestOccurrence(definition, instant, boundMs) {
  const currentMinute = Math.floor(instant.getTime() / 60_000) * 60_000;
  const floor = currentMinute - boundMs;
  for (let ms = currentMinute - 60_000; ms >= floor; ms -= 60_000) {
    const at = new Date(ms);
    const parts = zonedParts(at, definition.timezone);
    if (matches(definition.schedule.cron, parts)) return { key: occurrenceKey(parts), instant: at };
  }
  return undefined;
}

export function createScheduler(options) {
  const {
    directory,
    statePath,
    ledgerPath,
    requestsDirectory,
    alivePath: alivePathOption,
    now = () => new Date(),
    log = () => {},
    resolveWorkspace,
    dispatch,
    isBusy = async () => false,
    placeIntoFolder,
    hostIdentity = process.env.HOST_IDENTITY,
  } = options;

  const inFlight = new Set();
  /** Sessions already filed, so the post-completion attempt can skip them. */
  const filed = new Set();
  const pending = new Set();
  const reportedDefinitionErrors = new Map();
  const workspaceCache = new Map();
  let running = false;
  let previousTickAt;
  let warnedMissingHost = false;
  let warnedForeignRequest = false;
  let dispatchableHere = false;

  // One run at a time, across every task: two automations writing the same
  // files or the same memory tree must not overlap. A dispatch takes the lane
  // and holds it until its session's completion settles.
  let laneHeldBy;
  // When a due run first found the machine busy, so the wait can be bounded.
  const waitingSince = new Map();
  let busyThisTick;
  let warnedBusyFailure = false;

  /**
   * Is any session anywhere in the middle of a turn? `runtime: "busy"` covers
   * streaming, compaction, a running tool and queued messages — everything that
   * could write while an automation writes too.
   */
  async function machineBusy() {
    if (busyThisTick === undefined) {
      busyThisTick = await Promise.resolve()
        .then(() => isBusy())
        .catch((error) => {
          if (!warnedBusyFailure) {
            warnedBusyFailure = true;
            log("warn", `could not read session activity (${error instanceof Error ? error.message : String(error)}); assuming quiet`);
          }
          return false;
        });
    }
    return busyThisTick;
  }

  /** A definition with `host:` runs only where HOST_IDENTITY is one of its names. */
  // A restart is not a gap: the process can bounce in seconds and miss nothing.
  // `.state/alive` records the last time a tick ran, at most once a minute, so a
  // start knows how long the scheduler was actually absent.
  const alivePath = alivePathOption ?? join(dirname(statePath), "alive");
  // Named after the liveness file's host suffix, so two hosts sharing a
  // definitions directory never share a queue.
  const placementsPath = join(dirname(statePath), `placements${basename(alivePath).replace(/^alive/u, "")}.json`);
  let aliveRead = false;
  let aliveAt;
  let aliveWrittenAt = 0;

  async function restartGap(instant) {
    if (!aliveRead) {
      aliveRead = true;
      try {
        const stamp = Date.parse((await readFile(alivePath, "utf8")).trim());
        if (Number.isFinite(stamp)) aliveAt = stamp;
      } catch {
        aliveAt = undefined;
      }
    }
    if (aliveAt === undefined) return 0;
    return Math.max(60_000, Math.min(instant.getTime() - aliveAt, MAX_CATCHUP_MS));
  }

  async function touchAlive(instant) {
    if (instant.getTime() - aliveWrittenAt < 60_000) return;
    aliveWrittenAt = instant.getTime();
    try {
      await mkdir(dirname(alivePath), { recursive: true });
      await writeFile(alivePath, `${instant.toISOString()}\n`, "utf8");
    } catch (error) {
      log("warn", `could not write ${alivePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * File a dispatched conversation, retrying while its transcript does not exist.
   *
   * A placement is dropped for a session the folder store cannot see, and a
   * session created one moment ago is hosted before it is persisted — so the
   * first attempt after dispatch is routinely too early, and the run then lands
   * ungrouped with nothing in the ledger to say so. Each attempt is idempotent,
   * so retrying costs a three-line write in the common case. Never throws: a lost
   * folder entry must not fail a run.
   */
  async function fileIntoFolder(sessionId, folder) {
    if (placeIntoFolder === undefined || filed.has(sessionId)) return false;
    try {
      if (await placeIntoFolder(sessionId, folder)) {
        filed.add(sessionId);
        return true;
      }
    } catch (error) {
      log("warn", `could not file ${sessionId} into "${folder}": ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  /**
   * A placement that has not been confirmed yet, kept on disk.
   *
   * How long a session takes to become visible to the folder store is a property
   * of the machine — five seconds here, longer on a loaded host — so any fixed
   * ladder of retries is a guess about hardware. The intent is written down
   * instead and re-tried on every tick until the read-back confirms it, which
   * makes the wait unbounded and survives a restart, at the cost of one small
   * file. Entries older than a day are dropped: a session that never became
   * visible is gone.
   */
  async function readPendingPlacements() {
    try {
      const parsed = JSON.parse(await readFile(placementsPath, "utf8"));
      if (parsed !== null && typeof parsed === "object") return parsed;
    } catch (error) {
      if (error.code !== "ENOENT") log("warn", `could not read ${placementsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {};
  }

  async function writePendingPlacements(entries) {
    try {
      await mkdir(dirname(placementsPath), { recursive: true });
      await writeFile(placementsPath, `${JSON.stringify(entries, null, 1)}\n`, "utf8");
    } catch (error) {
      log("warn", `could not write ${placementsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function queuePlacement(sessionId, folder) {
    const entries = await readPendingPlacements();
    entries[sessionId] = { folder, at: now().toISOString() };
    await writePendingPlacements(entries);
    if (await fileIntoFolder(sessionId, folder)) {
      const after = await readPendingPlacements();
      delete after[sessionId];
      await writePendingPlacements(after);
    }
  }

  /** One attempt per outstanding placement, on every tick. */
  async function flushPlacements() {
    const entries = await readPendingPlacements();
    const ids = Object.keys(entries);
    if (ids.length === 0) return;
    let changed = false;
    for (const sessionId of ids) {
      const entry = entries[sessionId];
      if (typeof entry?.folder !== "string") { delete entries[sessionId]; changed = true; continue; }
      const at = Date.parse(entry.at);
      if (Number.isFinite(at) && now().getTime() - at > PLACEMENT_EXPIRE_MS) {
        delete entries[sessionId]; changed = true;
        log("info", `gave up filing ${sessionId} into "${entry.folder}": the session never became visible`);
        continue;
      }
      if (await fileIntoFolder(sessionId, entry.folder)) { delete entries[sessionId]; changed = true; }
    }
    if (changed) await writePendingPlacements(entries);
  }

  /** Wait for the lane, then take it. The returned release is idempotent. */
  async function acquireLane(definition, instant) {
    while (laneHeldBy !== undefined) {
      const age = instant.getTime() - laneHeldBy.startedAt;
      if (age >= LANE_STALE_MS) {
        log("warn", `run ${laneHeldBy.slug} has held the lane ${Math.round(age / 60_000)}m; launching ${definition.slug} anyway`);
        break;
      }
      await laneHeldBy.done;
    }
    let release;
    const done = new Promise((resolve) => {
      release = resolve;
    });
    const entry = { slug: definition.slug, startedAt: instant.getTime(), done };
    laneHeldBy = entry;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (laneHeldBy === entry) laneHeldBy = undefined;
      release();
    };
  }

  function hostAllows(definition) {
    if (definition.hosts === undefined) return true;
    if (hostIdentity === undefined || hostIdentity === "") {
      if (!warnedMissingHost) {
        warnedMissingHost = true;
        log("warn", "HOST_IDENTITY is unset; `host:` filters are ignored");
      }
      return true;
    }
    return definition.hosts.includes(hostIdentity);
  }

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
    let releaseLane = () => {};
    try {
      releaseLane = await acquireLane(definition, now());
      const run = await dispatch({
        projectId: selection.projectId,
        workspaceId: selection.workspaceId,
        prompt,
        model: definition.model,
        thinkingLevel: definition.thinkingLevel,
      });
      await record(definition, occurrence, trigger, "dispatched", { sessionId: run.sessionId });
      if (definition.folder !== undefined && placeIntoFolder !== undefined) {
        // Navigation metadata for a conversation that already exists: never a
        // reason for the run to be called failed.
        void queuePlacement(run.sessionId, definition.folder);
      }
      const completion = Promise.resolve(run.completion)
        .then((result) => {
          // One more attempt once the turn is over, immediately and without
          // holding anything up: the ladder above covers a session that is
          // created and idles, this covers one whose transcript only appears
          // when it finishes.
          if (definition.folder !== undefined) void fileIntoFolder(run.sessionId, definition.folder);
          return result;
        })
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
        }))
        .finally(releaseLane);
      pending.add(completion);
      void completion.finally(() => pending.delete(completion));
      return { sessionId: run.sessionId };
    } catch (error) {
      releaseLane();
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
      if (!hostAllows(definition)) {
        // Left in place deliberately: the host the request was meant for may read
        // the same directory, and consuming it here would take the run away from
        // the host that can actually do it.
        if (!warnedForeignRequest) {
          warnedForeignRequest = true;
          log("info", `dispatch request ${name} is for another host; leaving it for that host`);
        }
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

      // Outstanding placements get one attempt per tick: a session that was not
      // visible when it was created becomes visible when it becomes visible.
      await flushPlacements();

      busyThisTick = undefined;
      // Whether this host can run anything at all. A host whose definitions are
      // all filtered out by `host:` still ticks, but it is not awake in any sense
      // the record needs, so it must not stamp `.state/alive` — on a two-host
      // setup a mirror that stamps liveness writes a file the other host also
      // writes, and the sync tool then reports a conflict on every run.
      dispatchableHere = false;
      for (const definition of definitions) {
        if (!definition.enabled) continue;
        if (!hostAllows(definition)) continue;
        dispatchableHere = true;
        // Fresh per definition: a previous launch may have blocked for minutes.
        const instant = new Date(now());
        const previous = state.tasks[definition.slug] ?? {};
        let dueKey;
        let trigger = "scheduled";
        if (definition.schedule.kind === "cron") {
          const parts = zonedParts(instant, definition.timezone);
          if (matches(definition.schedule.cron, parts)) {
            const key = occurrenceKey(parts);
            if (previous.lastOccurrence === key) continue;
            dueKey = key;
          } else {
            // Nothing matches this minute. A missed occurrence is recovered once
            // when the gap since the last tick is large enough to have hidden it —
            // overnight sleep, a restart, a suspended container.
            const bound = previousTickAt === undefined
              ? await restartGap(instant)
              : Math.max(60_000, Math.min(instant.getTime() - previousTickAt, MAX_CATCHUP_MS));
            const missed = latestOccurrence(definition, instant, bound);
            if (missed === undefined) continue;
            if (previous.lastOccurrence !== undefined && missed.key <= previous.lastOccurrence) continue;
            dueKey = missed.key;
            trigger = "catch-up";
          }
        } else {
          if (Date.parse(definition.schedule.at) > instant.getTime()) continue;
          if (previous.lastOccurrence === definition.schedule.at) continue;
          dueKey = definition.schedule.at;
        }
        // A scheduled run waits for the machine to be quiet; a manual dispatch is
        // a person asking now, and does not. The occurrence is left unclaimed
        // while waiting, so it simply runs at the first tick that is free.
        if (trigger !== "manual" && (await machineBusy())) {
          const since = waitingSince.get(definition.slug) ?? instant.getTime();
          waitingSince.set(definition.slug, since);
          if (instant.getTime() - since < BUSY_WAIT_MS) continue;
          log("warn", `${definition.slug} has waited ${Math.round((instant.getTime() - since) / 60_000)}m for a quiet machine; dispatching anyway`);
        }
        waitingSince.delete(definition.slug);
        // Claim the occurrence before awaiting, so a slow dispatch cannot double-fire.
        state.tasks[definition.slug] = { ...previous, lastOccurrence: dueKey, lastTrigger: trigger };
        await writeState(statePath, state);
        const result = await launch(definition, dueKey, trigger);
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
      const endedAt = now();
      previousTickAt = endedAt.getTime();
      if (dispatchableHere) await touchAlive(endedAt);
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
