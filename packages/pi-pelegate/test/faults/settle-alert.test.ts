// A settle that does not get through must reach the owner of a pi session (#26). pi's own logger
// drops `info` and `warn`, so the root is built here without the world's capturing logger, and what
// the owner sees is what pi's UI was asked to show.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { claimProcessLock } from "@jszaday/pelegate/store/lock";
import { rootWorld } from "../support/root-world.ts";

for (const [name, block, expected] of [
  [
    "a damaged settle claim",
    (claim: string) => writeFileSync(claim, "not a claim directory"),
    /could not settle agent "worker".*delete it and the next scan/,
  ],
  [
    "a settle claim held for long",
    (claim: string) => void claimProcessLock(claim),
    /"worker" is not settled.*holds its settle claim/,
  ],
] as const)
  test(`${name} is shown to the owner of a pi session once (#26)`, async (t) => {
    const world = rootWorld(t);
    const deps = world.deps.bind(world);
    world.deps = (...args) => {
      const { logger: _, ...rest } = deps(...args);
      return args[0].PELEGATE_MAILBOX === undefined ? rest : { ...rest, logger: args[2] };
    };
    world.writeSettings({ health: { staleScanMs: 1000 }, lock: { assignmentWaitMs: 2000 } });
    world.writeDefinition("worker", {});
    const owner = await world.startOwner();
    const out = await world.drive(
      owner.pi.callTool("delegate_agent", { definition: "worker", task: "work" }),
    );
    assert.equal(out.isError, false, out.text);
    const launch = world.hc.callsTo("terminal.run").at(-1)!.params as {
      env: Record<string, string>;
    };
    block(join(launch.env.PELEGATE_MAILBOX!, ".settling"));
    world.hc.exit(world.child("worker").terminal);
    const shown = () => owner.pi.notifications.filter((n) => expected.test(n.text));
    await world.until(() => shown().length > 0);
    for (let i = 0; i < 200; i++) {
      await world.settle();
      world.clock.advance(world.stepMs);
    }
    assert.equal(shown().length, 1);
  });
