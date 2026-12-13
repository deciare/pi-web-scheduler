# TODO

## A visual dashboard for automations

**Asked by Aria, 2026-12-11.** Server half landed 2026-12-11 (`src/automations.js`,
`src/peer.js`, wired through `activate`'s `peer.request`); the browser half is what
remains, and the package is still server-only until it exists.

A panel listing every configured automation with its schedule and timezone, the time and
status of its last run, the time of its next run, and buttons to run it now, enable or
disable it, edit it, or delete it. Today the interface is `scripts/next.js`, the ledger,
and `~/airi/scripts/run-now`.

Constraints that shape it, in order:

- **The definition files stay the source of truth.** Every button is a file edit or a
  request file drop; nothing the panel stores may become authoritative. That is the whole
  reason this scheduler exists instead of the SQLite one.
- **Do not hand-roll the UI.** The host has a browser-plugin half (`piWeb.plugins[]` can
  carry both a `browserModule` and a `serverModule`, which is how Search and Files add a
  tab) and a paired-request `peer` channel between them. A dashboard should be that, not
  a bespoke HTTP server.
- **Next run** comes from the same matcher as `scripts/next.js`; a second implementation
  would drift.
- A run button is just `requests/<slug>.json`, which the scheduler already consumes, so
  the browser half needs no new daemon route.

Cost to weigh: the package stops being server-only, and a browser entry is a second
thing to install and reload. Worth it if there is more than one automation; at four it
is a convenience.

### What the server half now provides

Six peer operations, each a thin wrapper over `src/automations.js` and each answering in
the `{ ok, data }` / `{ ok, error }` envelope the host renders as a transport failure if
thrown:

| operation | input | does |
| --- | --- | --- |
| `automations.list` | `{}` | every definition with schedule, next run, last ledger line, `hostMatch`; per-file parse errors reported beside the list, never instead of it |
| `automations.read` | `{ slug }` | the file verbatim plus its parsed summary |
| `automations.write` | `{ slug, text }` | validates with `parseDefinition` **before** writing; a rejected edit leaves the running definition untouched |
| `automations.enabled` | `{ slug, enabled }` | rewrites only the `enabled:` line, keeping its comment and every other byte; inserts the key above the closing `---` when absent; re-parses before writing |
| `automations.run` | `{ slug }` | drops `requests/<slug>-<epoch>.json`; the next tick consumes it — no new daemon route |
| `automations.remove` | `{ slug }` | moves the file to `.state/archive/<slug>-<iso>.md`; never deletes |

Next run is computed with `nextAfter` from `src/cron.js`, the same function `scripts/next.js`
uses, so the panel cannot drift from the CLI. Writes are temp-file + rename. Slugs must
match `[A-Za-z0-9][A-Za-z0-9._-]*` and must resolve to an existing definition, so no input
reaches the filesystem as a path.

### What the browser half needs

1. `browser/` built with esbuild into a committed bundle, following
   `pi-web-file-manager`'s layout (`src/browser/index.ts` manifest, one panel element):
   `piWeb.plugins[0].browserModule` + `browserRoot`, which /data/pi-web discovers from
   `package.json`.
2. A panel that renders one row per automation: name, cron expression and timezone,
   `next.local`, last status and stamp, and four buttons (run / enable or disable / edit /
   delete). Run and enable are single peer calls; edit posts the whole file back through
   `automations.write`, which is also the validation gate.
3. `peer.request` is reached through `panelContext.backend.forScope({ kind: "machine" })`,
   as the file manager does; there is no URL and no fetch.
4. Deleting is a move into `.state/archive` — say so in the confirmation, because a panel
   that implies permanent deletion would misrepresent what happens.

## Per-host state when both machines run tasks

**Asked by Aria, 2026-12-13.** `host:` already chooses which tasks run where, but the
runtime files assumed one dispatcher: `state.json` read-modify-written whole by two
hosts loses the other's `lastOccurrence`, `alive` measured each host's gap from the
other's ticks, and `ledger.md` was two appenders into a file the sync resolved
whole-file.

Done: `state.<host>.json`, `alive.<host>`, `ledger.<host>.md`, with `default` when
`HOST_IDENTITY` is unset, a one-time carry-forward from the shared files, and
`requests/` left shared on purpose because a manual run may be dropped on the machine
that does not run that task. The remaining question is only housekeeping: the sync tool
must exclude the per-host files, which is `policy.json` on the host rather than code.

## Done

### File automation sessions into a folder-tree folder

Shipped 2026-12-11: `folder: Beats` in front matter, filed at dispatch, created at top
level if missing, silent on a pi-web without patches `0009`/`0010`. Aria's call on the
ordering question below: archiving losing the placement is fine — she wants the runs
that stay unarchived to land somewhere consistent, which is exactly what filing at
dispatch gives.

The original reasoning, kept because it explains the shape:

Filing is house-specific. pi-web's navigation tree is house patches `0009` (daemon) and
`0010` (browser): `session-folders.json`, written through
`PUT /navigation/placements/:sessionId` and the folder routes on the session daemon. No
host capability exposes it — `catalog` is read-only, `session-lifecycle` has pin, archive
and restore but no placement.

Archival prunes placements, so filing at dispatch and filing at completion produce two
different features; see Aria's decision above.
