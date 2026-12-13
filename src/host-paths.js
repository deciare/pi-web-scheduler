/**
 * pi-web-scheduler
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from "node:path";

/**
 * A filesystem-safe name for the machine a scheduler is running on.
 *
 * Two hosts may run different sets of automations from the same definitions
 * directory, and each keeps its own occurrence state, liveness stamp and run
 * ledger. Those files therefore have to be named per host — one shared
 * `state.json` has two writers, and the last tick to finish silently deletes the
 * other host's `lastOccurrence`, which is exactly the duplicate that file exists
 * to prevent.
 *
 * An unset identity is not an error here: `host:` filters are ignored without
 * one, so the state is shared on purpose and called `default`. The parameter has
 * no default for that reason — falling back to the environment would make an
 * explicit "no identity" impossible to express.
 */
export function hostSlug(identity) {
  const raw = (identity ?? "").trim().toLowerCase();
  const slug = raw.replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug === "" ? "default" : slug.slice(0, 32);
}

/**
 * The machine-owned files inside a definitions directory's `.state`.
 *
 * `requests/` is deliberately not per host: a manual run may be dropped on one
 * machine for a task the other one runs, so that directory is the one path meant
 * to cross.
 */
export function stateLocations(stateDirectory, identity) {
  const slug = hostSlug(identity);
  return {
    statePath: join(stateDirectory, `state.${slug}.json`),
    alivePath: join(stateDirectory, `alive.${slug}`),
    ledgerPath: join(stateDirectory, `ledger.${slug}.md`),
    requestsDirectory: join(stateDirectory, "requests"),
  };
}
