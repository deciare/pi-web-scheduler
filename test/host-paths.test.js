import assert from "node:assert/strict";
import test from "node:test";
import { hostSlug, stateLocations } from "../src/host-paths.js";

test("an unset or blank identity is called default, not empty", () => {
  assert.equal(hostSlug(undefined), "default");
  assert.equal(hostSlug(""), "default");
  assert.equal(hostSlug("   "), "default");
});

test("a host name becomes a filesystem-safe slug", () => {
  assert.equal(hostSlug("val"), "val");
  assert.equal(hostSlug("  Weiss "), "weiss");
  assert.equal(hostSlug("my host/1"), "my-host-1");
  assert.equal(hostSlug("a.b"), "a-b");
});

test("the three machine-owned files carry the host, requests do not", () => {
  const locations = stateLocations("/tmp/automations/.state", "val");
  assert.equal(locations.statePath, "/tmp/automations/.state/state.val.json");
  assert.equal(locations.alivePath, "/tmp/automations/.state/alive.val");
  assert.equal(locations.ledgerPath, "/tmp/automations/.state/ledger.val.md");
  assert.equal(locations.requestsDirectory, "/tmp/automations/.state/requests");
});

test("two hosts never share an occurrence store", () => {
  const val = stateLocations("/s", "val");
  const weiss = stateLocations("/s", "weiss");
  assert.notEqual(val.statePath, weiss.statePath);
  assert.notEqual(val.alivePath, weiss.alivePath);
  assert.notEqual(val.ledgerPath, weiss.ledgerPath);
  assert.equal(val.requestsDirectory, weiss.requestsDirectory);
});
