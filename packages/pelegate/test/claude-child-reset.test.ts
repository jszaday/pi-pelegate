// A label whose earlier launch never started is reset and launched again in the same mailbox. The
// new child must begin with none of the earlier run's Claude files: queued or in-flight texts,
// reports, settled turns and turn marks.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { childRewake, type ChildContext } from "../src/cli/child-main.ts";
import { KINDS } from "../src/kinds/registry.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { CLAUDE_FILE_PREFIX, claudeFile } from "../src/store/paths.ts";
import { SCOPE_ID, serviceWorld } from "./support/service-harness.ts";

const RUN = "33333333-3333-4333-8333-333333333333";

test("a reset mailbox keeps nothing of the earlier run's Claude child", async (t) => {
  const w = serviceWorld();
  const agentDir = mkdtempSync(join(tmpdir(), "pelegate-reset-"));
  t.after(() => {
    w.cleanup();
    rmSync(agentDir, { recursive: true, force: true });
  });
  const dataRoot = join(agentDir, "pelegate");
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
  });
  const mailbox = store.locate(SCOPE_ID, "worker");
  store.claim(mailbox)();
  const open = () => openClaudeQueues(join(dataRoot, "mailboxes"), mailbox);
  const queued = (text: string) => ({ text, mode: "prompt" as const, at: 1 });
  const old = open();
  old.injections.append(queued("OLD-IN-FLIGHT"));
  const claim = old.injections.claim(old.injections.list()[0]!.name)!;
  old.injections.launch(claim, "abc", 1);
  old.injections.append(queued("OLD-TEXT"));
  old.reports.append({ text: "OLD-REPORT", wake: true, kind: "result", at: 1 });
  old.settled.append({ sessionId: "old", stopHookActive: false, at: 1, finalText: "OLD-ANSWER" });
  old.marks.noteTurnStarted(5);
  old.marks.noteTurnEnded(4);
  old.marks.setWaiting(true);
  old.marks.armWatch("old-watch");
  writeFileSync(join(mailbox, claudeFile("tools-listed")), "");
  writeFileSync(join(mailbox, claudeFile("stop-blocks")), "3");
  writeFileSync(join(mailbox, "claude-some-later-file"), "");

  store.reset(mailbox);

  assert.deepEqual(
    readdirSync(mailbox).filter((name) => name.startsWith(CLAUDE_FILE_PREFIX)),
    [],
  );
  const fresh = open();
  assert.deepEqual(fresh.settled.list(), []);
  assert.equal(fresh.marks.turnRunning(), false);
  assert.equal(fresh.marks.waiting(), false);
  fresh.injections.append(queued("THE-NEW-REQUEST"));
  const ctx: ChildContext = {
    env: {
      PELEGATE_CHILD: "1",
      PELEGATE_CHILD_TURN_HOOKS: "1",
      PELEGATE_WATCH_BACKSTOP_MS: "10000",
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: RUN,
      PELEGATE_OWNER_SESSION_ID: "owner",
      PELEGATE_SCOPE: SCOPE_ID,
      PELEGATE_LABEL: "worker",
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "scout",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    },
    agentDir,
    dataRoot,
    cwd: "/work",
    clock: w.clock,
    sessionId: "new",
  };
  let printed = "";
  const code = await childRewake({
    ctx,
    timeoutMs: 0,
    toolsWait: { maxMs: 0, settleMs: 0 },
    err: () => {},
    deliver: (text) => (printed += text),
  });
  assert.equal(code, 2);
  assert.match(printed, /THE-NEW-REQUEST/);
  assert.doesNotMatch(printed, /OLD-/);
});
