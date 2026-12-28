# pi-web-scheduler

**A PI WEB server plugin, not a Pi extension.** It runs inside the session daemon and
dispatches ordinary sessions; it adds no `pi` tools, and Pi never loads it. Its browser
half is the **Automations** panel (see [Dashboard](#dashboard)), which reads and edits
the same definition files through the package's peer channel.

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
    state.<host>.json   ← last occurrence per task; safe to delete
    alive.<host>        ← one line of ISO time, at most once a minute
    ledger.<host>.md    ← append-only run log; safe to delete
    requests/           ← drop a JSON file here to dispatch a task now
```

`<host>` is `HOST_IDENTITY` lowercased, or `default` when it is unset. The three
machine-owned files are per host because two hosts sharing one definitions directory
may run *different* tasks, and one shared store has two writers: whichever tick finishes
second silently drops the other's `lastOccurrence`, which is the duplicate the file
exists to prevent. `requests/` is not per host — a manual run may be dropped on the
machine that is not the one that runs that task.

* **Definitions** are ordinary Markdown under git. Editing one changes the schedule on
  the next tick — no restart, no import, no migration.
* **`state.<host>.json`** only prevents a duplicate run for the same occurrence. Delete it and
  the worst case is one repeated run. **`alive`** is one line of ISO time, rewritten at
  most once a minute; it only tells a restart how long the scheduler was away. A host
  whose tasks are all filtered out by `host:` never writes it — a mirror that stamps
  liveness writes a file the other host also writes, and a two-host sync then reports a
  conflict on every run.
* **`ledger.<host>.md`** is the record: one line per dispatch and outcome, append-only.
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
archive: true                             # optional, default true
host: val                                 # optional: only on these hosts
folder: Beats                             # optional: file the session here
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
  disable a schedule;
* `archive: false` removes the closing archival instruction (see below). Use it for a
  task whose conversation you mean to read, not for one whose artifact is the point;
* `folder: Beats` files the dispatched conversation into that folder in the navigation
  tree, creating it at the top level if it is missing (see below). An unconfirmed placement is
  written to `placements.<host>.json` and retried on every tick until the folder store
  reads it back: how long a new session takes to become visible depends on the machine,
  so a fixed number of retries is a guess about hardware. Entries expire after ten minutes — forty ticks, far more than the wait ever needs.
  Health says when filing is off entirely;
* `host: val` (or `host: val, weiss`) limits a task to machines whose `HOST_IDENTITY`
  matches. Absent means anywhere; an unset identity ignores the filter and logs a
  warning once, because a scheduler that silently runs nowhere is the worse failure.
  The filter applies to manual requests too: a request for a task this host may not run
  is logged and *left in the directory*, because the host it was meant for may be
  reading the same one.

## Dispatch

Each occurrence opens a **normal conversation** in the target workspace, through the
host's public `pi-sessions` capability. The transcript is ordinary session storage; the
artifact the task writes is the point. There is no browser dependency: the scheduler
runs inside the session daemon.

Nothing is retried. A failed launch is recorded as `failed` and that occurrence is
consumed. An overdue `at` task runs once on the next start.

**One run at a time.** Every dispatch takes a single lane and holds it until that
session's completion settles, so two tasks cannot be writing the same files or the same
memory tree at once. Runs queue behind each other, including several catch-ups after a
sleep. A run that holds the lane for more than 30 minutes is treated as stuck: the
waiting run goes ahead anyway and the bypass is logged, because a scheduler that never
runs again on account of one wedged session is worse than two runs overlapping. The lane
serialises automation runs only — a session a person started is invisible to it.

## Checking definitions

`node scripts/validate.js [--directory DIR]` parses every definition with *this copy's*
parser, prints each task's schedule, host, folder and next run, and exits non-zero if any
file is rejected. It prints its own name, version and path in the first line, because the
failure it exists for is skew: a definition can be valid for one copy of the package and
not another. Run it from the installed copy to ask "will the daemon accept these?", and
from the source tree to ask "will the next install?".

The plugin's health says the same thing without being asked: a rejected file makes it
report `degraded — N definition(s) rejected`, with the first error, so a task that has
silently stopped running is visible in Settings as well as in the ledger.

One rule follows from the same failure: **install the code that understands a new key
before putting the key in a definition.** A running scheduler rejects an unknown key
rather than ignoring it, so the definition stops running until the new code loads.

## Filing the conversation

`folder: Beats` puts the dispatched session into a folder in pi-web's navigation tree.
It is filed at dispatch, and archiving prunes a placement — that is patch `0009`'s
settled rule, and it is the right way round here: a run that archived itself needed no
attention and leaves no row behind, and a run that stayed open is filed where a person
will look for it.

This is the one place the scheduler is house-specific, so it is built to disappear. The
folder routes are patches `0009`/`0010`, not host capabilities: there is no capability
that sets a placement, only one that reads it. An unpatched pi-web answers 404, and the
module then turns itself off for the life of the process with a single info line. A
failed placement is logged and never fails the run — navigation metadata for a
conversation that already exists is not a reason to call it failed.

The daemon URL comes from `PI_WEB_SESSIOND_URL`, which the image already sets.

**Scheduled runs wait for a quiet machine.** Before claiming an occurrence the
scheduler asks the host catalog whether any session anywhere is `busy` — streaming,
compacting, running a tool, or holding queued messages. The occurrence is left
unclaimed and retried on the next tick, so an automation starts at the first moment
nothing else is writing. A manual request is a person asking now and does not wait. If
the machine has been busy for 30 minutes the run goes ahead anyway and says so in the
log. The check costs one session-list scan per tick while a run is due.

**A missed scheduled occurrence is caught up once.** When a tick finds that the gap
since the previous tick hid an occurrence, it dispatches that occurrence — under its
original key, with `trigger: catch-up` in the ledger — and then continues. A machine
that slept through three beats gets one run, not three: catch-up is coalescing by
construction.

The gap is measured from the last tick that actually ran: in memory while the process
lives, and across a restart from `.state/alive.<host>`, rewritten at most once a minute. A
container that bounces in three seconds catches nothing up; a machine that slept eight
hours catches up one run. The lookback is capped at 26 hours, so anything older is
simply gone, and a first start with no `alive` stamp catches nothing up at all. The stamp
is per host, so one machine being away never moves the other's catch-up window — and a
host whose tasks are all filtered out by `host:` never writes one at all.

## Session hygiene

Every dispatch creates a normal conversation, so a frequent heartbeat is several
conversations a day, and a badly chosen schedule can make automation sessions the
majority of the session list. Archiving is the answer, and it is a **pi-web** concept,
not a pi one: an archived session keeps its transcript but leaves the active list and
the default search scope.

Archival is a judgement about what the run produced, and the agent is the only party
holding it. The host does publish a `session-lifecycle` capability that can archive a
session from outside, but a scheduler that archived everything it dispatched would throw
away exactly the runs that needed a person, and a scheduler that decided from the
transcript would be reading minds. So the instruction is in the prompt: every dispatched
message ends with one closing block, appended here rather than repeated in each
definition. The artifact — the journal entry, the memory node, the log line — is what
survives; the conversation that produced it is scaffolding.

What that buys: the session list and its search show what people talked about, plus
exactly the automation runs that decided a person should look. A routine beat that
found nothing is not in the list at all. If archival ever silently stops happening,
the ledger still says `completed` and the session is visibly there — the failure mode
is clutter, not silence.

## Scheduling around provider peak hours

A schedule expressed in a local timezone moves against UTC when daylight saving
changes, and provider pricing windows are UTC. If two of a heartbeat's four hours are
cheap in December, one of them is peak-priced in July. So when the model has a peak
window, schedule in `timezone: UTC` and pick hours with an hour of margin on each side:
the local hour drifts by one across DST, the price does not.

For DeepSeek (checked 2026-12-11, `api-docs.deepseek.com/quick_start/pricing`): peak
is 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday, excluding Chinese public
holidays; everything else is half price. Avoid 01–04 and 06–10 by an hour — that is,
00, 05, 11–23 — and let weekends fall wherever they fall.

## Dashboard

The **Automations** panel is an application tab (third column, `scheduler.automations`;
`browser/pi-web-plugin.js`) listing every task with its schedule and timezone, its last
ledger line, its next run, and buttons to **Run now**, **Enable/Disable**, **Edit** and
**Delete**. It is plain DOM — no bundler, no dependencies — and reads and mutates only
through the server half's six peer operations (`src/peer.js`): a run drops a request
file, enable/disable rewrites the `enabled:` line, save validates the whole definition
before it replaces the running one, and delete moves the file to `.state/archive/`
(saying so in the confirmation). The panel stores nothing, so the files stay the only
authority, and it shows parse errors beside the list rather than instead of it.

Editing a task's front matter or prompt in the panel is the same edit as in a text
editor; a change lands on the next tick. After installing or upgrading the package the
session daemon must restart and the browser reload for the browser module to be served.

## Install and enable

**In this deployment the loaded copy is not this directory.** PI WEB discovers the live
copy at `/data/pi-web/plugins/airi-scheduler`, a directory on the pi-web data volume, so
an edit here changes nothing until it is installed across and the daemon restarts:

```sh
node scripts/install.js          # $PI_WEB_DATA_DIR/plugins, otherwise pass the directory
```

That is deliberate, and it is the house pattern: the live instance loads a known-good
copy, never the tree being edited. Edits here are drafts until the copy is refreshed.
The installer stages the copy and swaps it in, refuses a destination it cannot identify,
and leaves the previous install in place if the copy fails.

This is a PI WEB plugin only, with no Pi extension component. It is discovered by PI WEB
from the local plugins directory (`$PI_WEB_DATA_DIR/plugins`) and appears under **Other
PI WEB plugins**. Do **not** list it in Pi's `packages` as well: the same plugin id would
be declared twice, and PI WEB would report a duplicate-id conflict.

1. Enable the plugin. In `/data/config/pi-web/config.json`:

   ```json
   "plugins": { "airi-scheduler": { "enabled": true } }
   ```

2. Restart the session daemon (host side; this interrupts active sessions):

   ```sh
   pi-web-docker restart-sessiond     # or: docker compose restart sessiond
   ```

3. Reload the browser. The ledger gets a line on the first dispatch; until then the task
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
* One run per occurrence per task. Catch-up runs the most recent missed occurrence once,
  never a backlog; no retry, no jitter.
* No per-task tool allowlist — a dispatched session has the workspace's normal tools.
* No notification channel. A dispatched session cannot message an existing conversation
  without a fixed session id; if that becomes necessary, the next step is a router task
  or a waker, not a hidden default here. The host does expose a `pi-session-events`
  capability that can connect to a hosted session's event bus and emit into it; it is
  undocumented, and it is where a waker would start.
* No folder assignment. Filed sessions would need the house folder-tree patches
  (`0009`/`0010`) or pi-web internals, and a scheduler that required either would stop
  being a plain pi package. The option is open; the coupling is not worth it yet.
