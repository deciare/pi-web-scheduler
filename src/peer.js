/**
 * The browser half's door: `peer.request(operation, input)` reaches these
 * handlers, and nothing else in the plugin does. Every reply is an envelope —
 * `{ ok: true, data }` or `{ ok: false, error }` — because a throw becomes a
 * transport-level failure the panel cannot tell apart from a lost connection.
 *
 * Operation names are lowercase and dotted; the host validates them against
 * `^[a-z][a-z0-9.-]*$` before the plugin sees them.
 *
 * The host accepts only JSON values in a reply — a record property carrying
 * `undefined` (an omitted `model`, a schedule's absent `at`, a ledger line with
 * no session id) is rejected as a whole, with the client seeing only a
 * transport-level error. So every successful reply is passed through
 * `jsonValue` here, and the internals may keep their honest `undefined` fields.
 */

import { AutomationsError } from "./automations.js";

/** A deep JSON copy with `undefined` record properties omitted. */
function jsonValue(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => jsonValue(item === undefined ? null : item));
  if (typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      output[key] = jsonValue(item);
    }
    return output;
  }
  return null;
}

const OPERATIONS = new Map([
  ["automations.list", (api) => api.list()],
  ["automations.read", (api, input) => api.read(input)],
  ["automations.write", (api, input) => api.write(input)],
  ["automations.enabled", (api, input) => api.setEnabled(input)],
  ["automations.run", (api, input) => api.run(input)],
  ["automations.remove", (api, input) => api.remove(input)],
]);

export function createPeer(api) {
  return {
    async request(context) {
      context.signal?.throwIfAborted?.();
      const handler = OPERATIONS.get(context.operation);
      if (handler === undefined) {
        return { ok: false, error: { code: "EINVAL", message: `unknown operation: ${String(context.operation)}` } };
      }
      try {
        return { ok: true, data: jsonValue(await handler(api, context.input)) };
      } catch (error) {
        const code = error instanceof AutomationsError || typeof error?.code === "string" ? error.code : "EIO";
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: { code, message } };
      }
    },
  };
}
