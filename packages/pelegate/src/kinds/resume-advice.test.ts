import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLAUDE_CANNOT_RESUME, keptForResume, resumeAdvice } from "./resume-advice.ts";

/** The tool's name, and advice that names resuming in words. */
const ADVICE =
  /resume_agent|\bresumable\b|\bresume (it|them|the|that|this|your|only|or)\b|\b(it|them|agent|session) resumed\b|\b(and|or|can|must|then) resume\b|\b(stopped or|cannot be) resumed/i;

const SRC = fileURLToPath(new URL("..", import.meta.url));

/**
 * Lines of code, not comments, that advise resuming. Each either takes a Claude Code agent's text
 * from resume-advice.ts or says who the tool is for. Lower a count freely; raise one only when the
 * new text cannot reach, or already excepts, a Claude Code agent.
 *
 * Only resuming is covered, in the phrasings ADVICE lists. New advice to use bg_kill or
 * read_agent_transcript, which are pi only too, is not caught here.
 */
const NAMED: Record<string, number> = {
  "adapters/env-reader.ts": 1,
  "definitions/agent-definitions.ts": 1,
  "kinds/resume-advice.ts": 4,
  "services/child-background.ts": 1, // only a pi child reports background tasks
  "services/child-runtime.ts": 8,
  "services/delegation.ts": 9, // refusals of a resume itself concern a session file: pi only
  "services/inspection.ts": 1,
  "services/messaging-format.ts": 1,
  "services/messaging.ts": 3,
  "services/owner-watcher.ts": 1,
  "services/shared/terminate.ts": 1, // the pi side of request.claude
  "services/status-attention.ts": 3, // a call needs a session file, which only a pi agent has
  "services/status-exit.ts": 1, // likewise
  "settings/sections/delegation.ts": 3,
  "tools/delegate-agent.ts": 1,
  "tools/list-agents.ts": 2,
  "tools/resume-agent.ts": 1,
  "tools/stop-agent.ts": 3,
};

test("no new text advises resuming without deciding about Claude Code agents", () => {
  const found: Record<string, number> = {};
  for (const entry of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    // The journal and the store say "resume" about reading files, never about agents.
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts") || /^(journal|store)\b/.test(entry))
      continue;
    const lines = readFileSync(join(SRC, entry), "utf8").split("\n");
    const count = lines.filter((line) => ADVICE.test(line) && !/^\s*(\/\/|\/?\*)/.test(line));
    if (count.length > 0)
      found[relative(SRC, join(SRC, entry)).split(sep).join("/")] = count.length;
  }
  assert.deepEqual(
    found,
    NAMED,
    "A file advises resuming a different number of times. Take the text from resumeAdvice or keptForResume, or say there who the tool is for, then update NAMED.",
  );
});

test("a Claude Code agent is told what to do instead; a pi agent keeps its advice", () => {
  assert.equal(resumeAdvice(false, "Use resume_agent."), "Use resume_agent.");
  assert.equal(resumeAdvice(true, "Use resume_agent."), CLAUDE_CANNOT_RESUME);
  assert.equal(keptForResume(["a"], new Set()), "Their sessions are kept for resume_agent.");
  assert.doesNotMatch(keptForResume(["c"], new Set(["c"])), /resume_agent/);
  assert.match(
    keptForResume(["a", "c"], new Set(["c"])),
    /kept for resume_agent\. c ran on Claude/,
  );
});
