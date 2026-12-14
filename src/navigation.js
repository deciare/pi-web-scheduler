/**
 * Folder filing through the house folder-tree routes.
 *
 * These routes are house patches `0009` (daemon) and `0010` (browser), not host
 * capabilities: `catalog` can read a session's archived flag but nothing can set
 * a placement. So this module speaks HTTP to the session daemon, and an
 * unpatched pi-web simply answers 404 — which is the normal case and is treated
 * as "this feature is off", not as an error.
 *
 * The routes, from the patch:
 *
 *   GET /navigation/tree                      → { revision, folders: [{id, parentId, name}], ... }
 *   PUT /navigation/folders                   → { operations: [{ type: "create", parentId, name }] }
 *   PUT /navigation/placements/:sessionId     → { folderIds: [id] }
 *
 * Nothing here may fail a dispatch. A placement is navigation metadata for a
 * conversation that already exists; losing it costs a folder entry, not a run.
 */

const TREE = "/navigation/tree";
const FOLDERS = "/navigation/folders";
const placements = (sessionId) => `/navigation/placements/${encodeURIComponent(sessionId)}`;

export function createNavigation({ baseUrl, log = () => {}, timeoutMs = 3000, fetchImpl = globalThis.fetch }) {
  const root = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  let availability = "unknown"; // unknown | available | unavailable
  let lastOutcome = "none"; // none | ok | failed
  let said = false;

  const call = (path, init = {}) =>
    fetchImpl(new URL(path.replace(/^\//u, ""), root), {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });

  async function readTree() {
    const response = await call(TREE);
    if (!response.ok) throw Object.assign(new Error(`tree answered ${String(response.status)}`), { status: response.status });
    return response.json();
  }

  const folderNamed = (tree, name) => (Array.isArray(tree?.folders) ? tree.folders : []).find((folder) => folder?.name === name);

  return {
    /** unknown until a call has been tried, then available or unavailable. */
    availability: () => availability,
    /** The outcome of the most recent placement, so a status line can say it. */
    lastOutcome: () => lastOutcome,

    /**
     * File one conversation into a folder, creating the folder if it is missing.
     * Returns true when the placement is written, false otherwise. Never throws.
     */
    async place(sessionId, folderName) {
      if (availability === "unavailable") return false;
      try {
        let tree;
        try {
          tree = await readTree();
          availability = "available";
        } catch (error) {
          // A 404 is a pi-web without the patches: permanent, and quiet. Anything
          // else is a transient failure and gets another chance next time.
          if (error?.status === 404) availability = "unavailable";
          if (!said) {
            said = true;
            log("info", `folder filing is off: ${error instanceof Error ? error.message : String(error)}`);
          }
          return false;
        }

        let folder = folderNamed(tree, folderName);
        if (folder === undefined) {
          const created = await call(FOLDERS, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operations: [{ type: "create", parentId: null, name: folderName }] }),
          });
          if (!created.ok) throw new Error(`creating "${folderName}" answered ${String(created.status)}`);
          const state = await created.json().catch(() => undefined);
          folder = folderNamed(state, folderName) ?? folderNamed(await readTree(), folderName);
        }
        if (folder === undefined) throw new Error(`"${folderName}" is not in the tree after creating it`);

        const placed = await call(placements(sessionId), {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ folderIds: [folder.id] }),
        });
        if (!placed.ok) throw new Error(`placing answered ${String(placed.status)}`);
        // A 200 means the write was accepted, not that the store kept it. A
        // placement for a session the tree cannot see yet is accepted and then
        // dropped on the next write, so the only honest success is reading it
        // back. Costs one GET; without it every early attempt looks like a win.
        const after = await readTree().catch(() => undefined);
        if (after?.placements !== undefined) {
          const kept = after.placements[sessionId];
          if (!Array.isArray(kept) || !kept.includes(folder.id)) {
            throw new Error("the placement was accepted and then dropped: the folder store cannot see this session yet");
          }
        }
        lastOutcome = "ok";
        return true;
      } catch (error) {
        lastOutcome = "failed";
        log("warn", `could not file ${sessionId} into "${folderName}": ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  };
}
