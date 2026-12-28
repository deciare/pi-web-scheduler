# TODO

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

### A visual dashboard for automations

**Asked by Aria, 2026-12-11; browser half shipped 2026-12-27.** The browser module is
`browser/pi-web-plugin.js` (plain DOM, no bundler, no dependencies; package.json gained
`browserRoot: "browser"` and `module`), one application panel `scheduler.automations`
titled **Automations** at order 62. It reuses the host's shared UI stylesheet via
`stylesheet-integration` and touches the server only through `peer.request` on the
`{ kind: "machine" }` scope: `automations.list/read/write/enabled/run/remove`.

Each row shows name and slug, schedule and timezone, next run (from the same matcher),
last ledger line, and pills for disabled / not-this-host; the controls are Run now,
Enable/Disable, Edit (a textarea dialog; save posts the whole file back, so a rejected
edit shows the parser's message and leaves the definition untouched), and Delete (a
confirmation that says the file moves to `.state/archive/` and nothing is deleted).
Parse errors appear above the list; every action reloads the list; helper functions are
covered by `test/browser.test.js` and the whole interaction flow was driven in a headless
Chromium harness against a stub peer.

Deployment: `node scripts/install.js` copies the package with the browser root; the
session daemon must restart (host side) and the browser reload for the module to be
served. The panel has not yet been seen in the running PI WEB.

The original constraints, kept because they still describe the shape:

- The definition files stay the source of truth. Every button is a file edit or a
  request file drop; nothing the panel stores may become authoritative.
- Do not hand-roll a new HTTP server: the host has a paired-request `peer` channel
  between a browser module and its server module, and the dashboard uses it.
- Next run comes from the same matcher as `scripts/next.js` (`nextAfter` in the
  server half), so the panel cannot drift from the CLI.
- A run button is just `requests/<slug>-<epoch>.json`, which the scheduler already
  consumes, so the browser half needed no new daemon route.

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
