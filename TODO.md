# TODO

## File automation sessions into a folder-tree folder

**Asked by Aria, 2026-12-11.** Wanted, deferred rather than rejected.

`~/airi/automations` is the folder for *definitions*. This is the other thing: the
conversation each run creates should be filed into a named folder in pi-web's navigation
tree, preferably chosen per task in the definition's front matter.

### Why it is not built yet

Filing is house-specific. pi-web's navigation tree is house patches `0009` (daemon) and
`0010` (browser): `session-folders.json`, read and written through
`PUT /navigation/placements/:sessionId` and the folder routes on the session daemon. No
host capability exposes it — `catalog` is read-only, `session-lifecycle` has pin, archive
and restore but no placement. So this package would have to speak to the daemon's own
HTTP surface, which only exists on a patched pi-web.

Aria's condition for building it: **fail silently on an unpatched pi-web.** A missing
route must never fail a dispatch, must not write an error to the ledger, and should log
at most one debug line. Feature detection, not a version check: try once, remember the
answer for the process lifetime, and stay quiet if the answer is no.

### Shape it should take

- `folder: Beats` in a definition's front matter, optionally a path (`Beats/Nightly`).
  Absent means no filing, which is the current behaviour.
- After `dispatch()` returns a session id, place it. Best-effort, after the ledger line,
  so a filing failure cannot consume an occurrence.
- Create a missing folder **only if the definition asks** — a scheduler that invents
  folders in someone's navigation tree is a scheduler that will one day collide with a
  rename. A `folder:` value that does not exist and is not creatable should be a
  definition error reported in the ledger, like any other.
- Keep it in its own module with no imports from the rest of the scheduler, so an
  unpatched pi-web runs the same code path minus the call.

### The interaction that needs deciding first

Archival prunes placements: patch `0009` prunes folder placement when a session is
archived. So for a routine run that calls `archive_self`, filing is undone a few seconds
later — which is either the point or a bug depending on what the folder is for:

- **"Every automation run, visible while it runs"** — filing must happen at dispatch,
  and archival will remove it. Fine, but the folder will look empty most of the time.
- **"Only the runs that need me, filed where I will look"** — filing must happen after
  the run decides *not* to archive, which means either the agent files itself (it has no
  routing tool today) or the scheduler files at completion after checking
  `catalog.sessions.get(...).archived`. That check is a real host capability, and this
  is probably the better design.

Decide that before writing code. The second version makes the folder a queue of things
awaiting a person, which is more useful than a log of things that already finished.
