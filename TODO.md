# TODO

## A visual dashboard for automations

**Asked by Aria, 2026-12-11.** Wanted, deferred.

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
