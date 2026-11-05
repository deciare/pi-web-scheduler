# airi-pi-scheduler

Scheduled agent tasks for PI WEB where **the files are the source of truth** and the
machine state is disposable.

The shipped `@jmfederico/pi-web-scheduled-tasks` package keeps task definitions, every
revision, and the whole execution history in a SQLite database. This package exists
because that is the wrong shape for this house: a definition you cannot diff is a
definition you cannot review, and a store you cannot rebuild is a store that becomes
authoritative by accident.

## What lives where

```
~/airi/automations/
  journal.md            ← a task: front matter + the prompt, verbatim
  heartbeat.md          ← another task
  .state/
    state.json          ← last occurrence per task; safe to delete
    ledger.md           ← append-only run log; safe to delete
    requests/           ← drop a JSON file here to dispatch a task now
```

* **Definitions** are ordinary Markdown under git. Editing one changes the schedule on
  the next tick — no restart, no import, no migration.
* **`state.json`** only prevents a duplicate run for the same occurrence. Delete it and
  the worst case is one repeated run.
* **`ledger.md`** is the record: one line per dispatch and outcome, append-only.
* **`requests/`** is the manual-dispatch channel: write `{"slug":"journal"}` into a new
  `.json` file and the next tick dispatches it. The file is consumed.

## Definition format

```markdown
---
name: Daily Journal
schedule: "15 7 * * *"          # or:  at: 2026-11-06T09:00:00-05:00
timezone: America/New_York
workspace: /data/home/airi      # must be a registered PI WEB workspace
model: openrouter/@preset/mimo-v2-6-pro   # optional
thinkingLevel: high                       # optional
enabled: true                             # optional, default true
---

The prompt, verbatim. The dispatched session receives this body unchanged,
after a short attribution header.
```

Rules:

* exactly one of `schedule` (five-field cron, numeric only) or `at` (ISO timestamp with
  an explicit offset);
* `timezone` is a required IANA name — there is no hidden default;
* cron matching is against the **local wall clock** in that zone, so `15 7 * * *` stays
  07:15 across DST;
* a broken file is reported in the ledger and skipped; the other tasks keep running;
* unrecognised front-matter keys are an error, not a comment — typos must not silently
  disable a schedule.

## Dispatch

Each occurrence opens a **normal conversation** in the target workspace, through the
host's public `pi-sessions` capability. The transcript is ordinary session storage; the
artifact the task writes is the point. There is no browser dependency: the scheduler
runs inside the session daemon.

Nothing is retried. A failed launch is recorded as `failed` and that occurrence is
consumed. Missed occurrences while the daemon is down are skipped; an overdue `at` task
runs once on the next start.

## Install and enable

1. Add the package path to Pi's package list. In `/data/pi-agent/settings.json`:

   ```json
   "packages": [ … , "/data/home/src/pi-scheduler" ]
   ```

2. Enable the plugin. In `/data/config/pi-web/config.json`:

   ```json
   "plugins": { "airi-scheduler": { "enabled": true } }
   ```

3. Restart the session daemon (host side; this interrupts active sessions):

   ```sh
   pi-web-docker restart-sessiond     # or: docker compose restart sessiond
   ```

4. Reload the browser. The ledger gets a line on the first dispatch; until then the task
   count is the only sign it is running.

Optional: `plugins.airi-scheduler.settings.directory` overrides
`~/airi/automations`.

## Verify

```sh
node --test test/*.test.js          # 33 tests: cron, parsing, tick, state, ledger
node scripts/next.js                # next occurrence per task, from the live definitions
```

`scripts/next.js` reads the same files the daemon does, so it answers "did my edit
land?" without waiting for a tick.

## Deliberate limits

* Minute granularity; no seconds, no randomised `H`.
* One run per occurrence per task; no catch-up, no retry, no jitter.
* No browser dashboard: `ledger.md` and `state.json` are the interface.
* No per-task tool allowlist — a dispatched session has the workspace's normal tools.
* No notification channel. A dispatched session cannot message an existing conversation
  without a fixed session id; if that becomes necessary, the next step is a router task
  or a waker, not a hidden default here.
