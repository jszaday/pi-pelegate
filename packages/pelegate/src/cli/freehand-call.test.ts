import assert from "node:assert/strict";
import test from "node:test";
import { EXIT_OK, EXIT_SERVICE, EXIT_USAGE } from "./run.ts";
import { parseChildCall, runChildCall, shellQuote } from "./freehand-call.ts";

const abs = (p: string) => (p.startsWith("/") ? p : `/work/${p}`);

test("notify and ask map onto the tool parameters; --file paths become absolute, result refs stay", () => {
  assert.deepEqual(parseChildCall(["notify", "half", "way"], abs), {
    ok: true,
    tool: "notify_owner",
    args: { message: "half way" },
  });
  assert.deepEqual(
    parseChildCall(["ask", "which colour?", "--file", "notes.txt", "--file", "result:a#1"], abs),
    {
      ok: true,
      tool: "await_owner",
      args: { question: "which colour?", files: ["/work/notes.txt", "result:a#1"] },
    },
  );
});

test("attach maps its words to refs; none clears the selection", () => {
  assert.deepEqual(parseChildCall(["attach", "result:a#1", "result:b#2"], abs), {
    ok: true,
    tool: "attach_handoff",
    args: { refs: ["result:a#1", "result:b#2"] },
  });
  assert.deepEqual(parseChildCall(["attach"], abs), {
    ok: true,
    tool: "attach_handoff",
    args: { refs: [] },
  });
});

test("bad arguments name the problem and the action", () => {
  for (const [argv, problem] of [
    [[], /a subcommand is required/],
    [["frobnicate"], /unknown subcommand "frobnicate"/],
    [["ask"], /ask needs the question/],
    [["notify", "  "], /notify needs the message/],
    [["notify", "x", "--bogus"], /unknown option "--bogus"/],
    [["notify", "x", "--file"], /--file needs a path/],
    [["attach", "--file", "f"], /attach takes result references/],
  ] as const) {
    const parsed = parseChildCall(argv, abs);
    assert.equal(parsed.ok, false, argv.join(" "));
    if (!parsed.ok) {
      assert.match(parsed.message, problem);
      assert.match(parsed.message, /Action:/);
    }
  }
});

test("runChildCall prints the answer, relays a tool error to stderr, and reports a dead driver", async () => {
  const run = async (call: () => Promise<{ text: string; isError: boolean }>, argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runChildCall(argv, {
      call,
      absolute: abs,
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
    });
    return { code, out, err };
  };
  const ok = await run(
    async () => ({ text: "Notification queued.", isError: false }),
    ["notify", "x"],
  );
  assert.deepEqual(ok, { code: EXIT_OK, out: ["Notification queued."], err: [] });
  const bad = await run(
    async () => ({ text: "No active assignment.", isError: true }),
    ["notify", "x"],
  );
  assert.deepEqual(bad, { code: EXIT_SERVICE, out: [], err: ["No active assignment."] });
  const gone = await run(async () => {
    throw new Error("driver did not answer. Action: end your turn.");
  }, ["ask", "q"]);
  assert.equal(gone.code, EXIT_SERVICE);
  assert.match(gone.err[0]!, /pelegate child: driver did not answer\. Action:/);
  const usage = await run(async () => ({ text: "", isError: false }), ["ask"]);
  assert.equal(usage.code, EXIT_USAGE);
});

test("shellQuote survives spaces and single quotes", () => {
  assert.equal(shellQuote("/a b/it's"), `'/a b/it'\\''s'`);
});
