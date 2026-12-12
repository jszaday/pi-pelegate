import assert from "node:assert/strict";
import test from "node:test";
import { agentState, RUN_ID } from "../../../test/support/store-fixtures.ts";
import {
  OWNER_SESSION_ID,
  ownerIdentity,
  serviceWorld,
} from "../../../test/support/service-harness.ts";
import { isHcError, isHcErrorKind } from "./hc-errors.ts";
import { agentLabels, LABEL_RUN, readAgentLabels } from "./hc-labels.ts";
import { findOwnedAgent, listOwnedAgents } from "./owned-agents.ts";
import { makeHcError } from "../../../test/support/fake-hc.ts";

test("hc labels round-trip; any missing or empty label yields undefined", () => {
  const values = { runId: RUN_ID, ownerSessionId: "o", scopeId: "s", label: "w" };
  const labels = agentLabels(values);
  assert.deepEqual(Object.keys(labels).sort(), [
    "pelegate.label",
    "pelegate.owner",
    "pelegate.run",
    "pelegate.scope",
  ]);
  assert.deepEqual(readAgentLabels(labels), values);
  for (const key of Object.keys(labels)) {
    assert.equal(readAgentLabels({ ...labels, [key]: "" }), undefined, key);
    const { [key]: _drop, ...rest } = labels;
    assert.equal(readAgentLabels(rest), undefined, key);
  }
  assert.equal(readAgentLabels(undefined), undefined);
});

test("isHcError recognises the structural error only", () => {
  assert.equal(isHcError(makeHcError("not_found", "x")), true);
  assert.equal(isHcErrorKind(makeHcError("live", "x"), "not_found", "live"), true);
  assert.equal(isHcErrorKind(makeHcError("io", "x"), "live"), false);
  assert.equal(isHcError(new Error("x")), false);
});

test("owned agents: only this owner session's agents are listed or found (R13)", (t) => {
  const w = serviceWorld({ identity: ownerIdentity() });
  t.after(w.cleanup);
  const write = (label: string, ownerSessionId: string, scopeId = w.identity.scopeId) => {
    const box = w.store.locate(scopeId, label);
    w.store.claim(box)();
    w.store.writeState(box, agentState({ label, ownerSessionId, scopeId }));
  };
  write("mine", OWNER_SESSION_ID);
  write("theirs", "other-session");
  write("elsewhere", OWNER_SESSION_ID, "other-scope");
  const listed = listOwnedAgents(w.store, w.identity);
  assert.deepEqual(
    listed.entries.map((e) => e.state.label),
    ["mine"],
  );
  const found = findOwnedAgent(w.store, w.identity, "mine");
  assert.equal(found.ok && found.value.state.label, "mine");
  for (const label of ["theirs", "elsewhere", "nope"]) {
    const r = findOwnedAgent(w.store, w.identity, label);
    assert.equal(r.ok, false, label);
    if (!r.ok) {
      assert.equal(r.error.code, "not_found");
      assert.match(r.error.action, /list_agents/);
    }
  }
  // Negative control: a different session id sees the other agent, not this one.
  const other = ownerIdentity({ sessionId: "other-session" });
  assert.deepEqual(
    listOwnedAgents(w.store, other).entries.map((e) => e.state.label),
    ["theirs"],
  );
});

test("labels constant name", () => {
  assert.equal(LABEL_RUN, "pelegate.run");
});
