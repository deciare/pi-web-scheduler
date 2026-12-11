/**
 * The browser half's door: `peer.request(operation, input)` reaches these
 * handlers, and nothing else in the plugin does. Every reply is an envelope —
 * `{ ok: true, data }` or `{ ok: false, error }` — because a throw becomes a
 * transport-level failure the panel cannot tell apart from a lost connection.
 *
 * Operation names are lowercase and dotted; the host validates them against
 * `^[a-z][a-z0-9.-]*$` before the plugin sees them.
 */

import { AutomationsError } from "./automations.js";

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
        return { ok: true, data: await handler(api, context.input) };
      } catch (error) {
        const code = error instanceof AutomationsError || typeof error?.code === "string" ? error.code : "EIO";
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: { code, message } };
      }
    },
  };
}
