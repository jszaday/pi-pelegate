import assert from "node:assert/strict";
import test from "node:test";
import { OWNER_SESSION_ID, serviceWorld } from "../../test/support/service-harness.ts";
import { agentState, uuid } from "../../test/support/store-fixtures.ts";
import { runningDelegations } from "./owner-side.ts";

test("running delegations: only this session's children with a request in progress", (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const { scopeId } = w.identity;
  const put = (label: string, patch: Parameters<typeof agentState>[0]) => {
    const box = w.store.locate(scopeId, label);
    w.store.claim(box)();
    w.store.writeState(box, {
      ...agentState({ ownerSessionId: OWNER_SESSION_ID, scopeId, label }),
      ...patch,
    });
  };
  const running = () => runningDelegations({ store: w.store }, w.identity);
  assert.deepEqual(running(), []);
  put("working", { lifecycle: "running", activeRequestId: uuid(1) });
  put("asking", { lifecycle: "awaiting-owner", activeRequestId: uuid(2) });
  put("done", { lifecycle: "settled" });
  put("foreign", { lifecycle: "running", activeRequestId: uuid(3), ownerSessionId: "other" });
  assert.deepEqual(running().sort(), ["asking", "working"]);
});
