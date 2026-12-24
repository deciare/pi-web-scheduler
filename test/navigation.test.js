import assert from "node:assert/strict";
import test from "node:test";
import { createNavigation } from "../src/navigation.js";

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test("places a session into an existing folder", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, method: init.method ?? "GET", body: init.body });
    if (target.endsWith("/navigation/tree")) {
      // The placement is only real once the tree reads it back.
      const placements = calls.filter((call) => call.method === "PUT").length > 0 ? { "01abc": ["f1"] } : {};
      return reply(200, { revision: 1, folders: [{ id: "f1", parentId: null, name: "Beats" }], placements });
    }
    if (target.includes("/navigation/placements/")) return reply(200, {});
    throw new Error(`unexpected ${target}`);
  };
  const navigation = createNavigation({ baseUrl: "http://daemon:8505", fetchImpl, log: () => {} });
  assert.equal(await navigation.place("01abc", "Beats"), true);
  assert.equal(calls.length, 3, "tree, placement, then a read-back to prove it was kept");
  assert.equal(calls[1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[1].body), { folderIds: ["f1"] });
});

test("creates a folder that is not in the tree", async () => {
  let folders = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, method: init.method ?? "GET", body: init.body });
    if (target.endsWith("/navigation/tree")) {
      const placements = calls.some((call) => call.method === "PUT") ? { "01abc": ["f9"] } : {};
      return reply(200, { revision: 1, folders, placements });
    }
    if (target.endsWith("/navigation/folders")) {
      folders = [{ id: "f9", parentId: null, name: "Beats" }];
      return reply(200, { revision: 2, folders });
    }
    if (target.includes("/navigation/placements/")) return reply(200, {});
    throw new Error(`unexpected ${target}`);
  };
  const navigation = createNavigation({ baseUrl: "http://daemon:8505/", fetchImpl, log: () => {} });
  assert.equal(await navigation.place("01abc", "Beats"), true);
  assert.deepEqual(JSON.parse(calls[1].body), { operations: [{ type: "create", parentId: null, name: "Beats" }] });
  assert.deepEqual(JSON.parse(calls[2].body), { folderIds: ["f9"] });
});

test("an unpatched daemon turns filing off after one quiet attempt", async () => {
  let calls = 0;
  const logged = [];
  const fetchImpl = async () => {
    calls += 1;
    return reply(404, { error: "not found" });
  };
  const navigation = createNavigation({ baseUrl: "http://daemon:8505", fetchImpl, log: (_l, m) => logged.push(m) });
  assert.equal(await navigation.place("01abc", "Beats"), false);
  assert.equal(await navigation.place("01def", "Beats"), false);
  assert.equal(calls, 1, "a missing route is permanent and is not retried");
  assert.equal(logged.length, 1);
});

test("a transient failure is retried and never throws", async () => {
  let attempt = 0;
  const fetchImpl = async (url, init = {}) => {
    attempt += 1;
    if (attempt === 1) throw new Error("socket hang up");
    if (String(url).endsWith("/navigation/tree")) {
      // A real tree always carries placements; this one never knows the session.
      return reply(200, { folders: [{ id: "f1", parentId: null, name: "Beats" }], placements: {} });
    }
    if (init.method === "PUT") return reply(200, {});
    throw new Error(`unexpected ${String(url)}`);
  };
  const navigation = createNavigation({ baseUrl: "http://daemon:8505", fetchImpl, log: () => {} });
  assert.equal(await navigation.place("01abc", "Beats"), false, "a dropped connection is not fatal");
  // The second attempt is accepted but not confirmed, so it is honestly a
  // failure: the tree cannot see the session yet.
  assert.equal(await navigation.place("01abc", "Beats"), false, "an unconfirmed placement is not a success");
  assert.equal(attempt, 4, "one failed read, then read/PUT/read twice");
});
