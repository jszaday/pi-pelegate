// Contract-drift tests (amendment A10): what pelegate sends and reads against the vendored hc 0.1.23
// OpenRPC schema (test/fixtures/hc.openrpc.json), plus negative controls proving the checks can fail.

import assert from "node:assert/strict";
import test from "node:test";
import type {
  HcForeground,
  HcHelloResult,
  HcInterruptResult,
  HcListResult,
  HcMachine,
  HcMethodMap,
  HcMethodName,
  HcReadResult,
  HcRemoveResult,
  HcServerStatus,
  HcStatus,
  HcStreamItem,
  HcTerminal,
} from "../../src/ports/hc.ts";
import { createHcClient } from "../../src/backend/hc-client.ts";
import { DEFAULTS } from "../../src/settings/schema.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { FakeHc } from "../support/fake-hc.ts";
import { until, WireServer } from "../support/rpc-server.ts";
import { errorsOf, fixture, methodOf, paramsValidator, resultValidator } from "./schema.ts";

// ---- the methods and fields the port relies on --------------------------------------------

const PORT_METHODS = {
  hello: true,
  "server.status": true,
  "terminal.run": true,
  "terminal.get": true,
  "terminal.list": true,
  "terminal.kill": true,
  "terminal.rm": true,
  "terminal.label": true,
  "terminal.read": true,
  "terminal.interrupt": true,
  "events.subscribe": true,
} satisfies Record<HcMethodName, true>;

const PARAM_FIELDS = {
  hello: [],
  "server.status": [],
  "terminal.run": [
    "argv",
    "cwd",
    "env",
    "labels",
    "parent",
    "outlive_parent",
    "no_notify",
    "size",
    "caller",
  ],
  "terminal.get": ["terminal", "caller"],
  "terminal.list": ["all", "labels"],
  "terminal.kill": ["terminal", "caller"],
  "terminal.rm": ["terminal", "caller"],
  "terminal.label": ["terminal", "labels"],
  "terminal.read": ["terminal", "lines", "caller"],
  "terminal.interrupt": ["terminal", "timeout"],
  "events.subscribe": ["terminal", "labels"],
} satisfies { [M in HcMethodName]: readonly (keyof HcMethodMap[M]["params"] & string)[] };

// Each result type pelegate reads, with the fields it reads, as [schema name, fields].
type Keys<T> = readonly (keyof T & string)[];
const RESULT_FIELDS: [string, readonly string[]][] = [
  [
    "Terminal",
    [
      "address",
      "labels",
      "argv",
      "cwd",
      "state",
      "created_ms",
      "pid",
      "parent",
      "status",
      "status_ms",
      "turn",
      "title",
      "foreground",
      "exit_code",
      "signal",
      "reason",
      "finished_ms",
    ] satisfies Keys<HcTerminal>,
  ],
  ["Status", ["state", "app", "kind", "msg", "title"] satisfies Keys<HcStatus>],
  ["Foreground", ["pid", "name", "argv", "cwd"] satisfies Keys<HcForeground>],
  [
    "HelloResult",
    [
      "generation",
      "version",
      "core",
      "framed",
      "features",
      "methods",
    ] satisfies Keys<HcHelloResult>,
  ],
  [
    "StatusResult",
    ["core", "version", "pid", "uptime_ms", "live", "finished"] satisfies Keys<HcServerStatus>,
  ],
  ["ListResult", ["terminals", "hidden_finished", "machines"] satisfies Keys<HcListResult>],
  ["MachineView", ["name", "state"] satisfies Keys<HcMachine>],
  ["RemoveResult", ["removed"] satisfies Keys<HcRemoveResult>],
  ["ReadResult", ["text", "complete", "how", "why"] satisfies Keys<HcReadResult>],
  ["InterruptResult", ["key", "outcome"] satisfies Keys<HcInterruptResult>],
  ["SubscribeResult", ["seq", "terminals"]],
];

// Exhaustiveness: a port field missing from the Terminal list fails typecheck.
const _terminalComplete: Exclude<
  keyof HcTerminal,
  (typeof RESULT_FIELDS)[0][1][number]
> extends never
  ? true
  : never = true;
void _terminalComplete;

test("every method the port uses is in the fixture, and every param field it sends is defined", () => {
  const names = new Set(fixture.methods.map((m) => m.name));
  for (const method of Object.keys(PORT_METHODS)) {
    assert.ok(names.has(method), `${method} missing from fixture; refresh it or fix the port`);
    const defined = new Set(methodOf(method).params.map((p) => p.name));
    for (const field of PARAM_FIELDS[method as HcMethodName]) {
      assert.ok(defined.has(field), `${method} has no param ${field} in the fixture`);
    }
  }
});

test("every result field the port reads is defined in the fixture schema", () => {
  for (const [schemaName, fields] of RESULT_FIELDS) {
    const schema = fixture.components.schemas[schemaName];
    assert.ok(schema, `schema ${schemaName} missing from fixture`);
    for (const field of fields) {
      assert.ok(
        field in schema.properties,
        `${schemaName}.${field} is read by the port but absent from the fixture`,
      );
    }
  }
});

// ---- requests and results from the fake ----------------------------------------------------

/** Drive every port method once with fully-populated params; returns each result by wire method. */
async function exercise(): Promise<{ fake: FakeHc; results: Record<string, unknown> }> {
  const fake = new FakeHc();
  const results: Record<string, unknown> = {};
  results.hello = await fake.hello();
  results["server.status"] = await fake.serverStatus();
  const owner = await fake.run({
    argv: ["pi"],
    cwd: "/w",
    env: {},
    labels: { "pelegate.role": "owner" },
    outlive_parent: false,
    no_notify: true,
  });
  const child = await fake.run({
    argv: ["pi", "--approve"],
    cwd: "/w",
    env: { PI_CODING_AGENT_DIR: "/a" },
    labels: { "pelegate.run": "r1" },
    parent: owner.address,
    outlive_parent: true,
    no_notify: true,
    size: { cols: 120, rows: 40 },
  });
  results["terminal.run"] = child;
  results["terminal.get"] = await fake.get(child.address);
  results["terminal.label"] = await fake.label(child.address, { "pelegate.state": "up" });
  fake.setReadText(child.address, "hello\nworld", { complete: false, why: "working" });
  results["terminal.read"] = await fake.read(child.address, { lines: 10 });
  results["terminal.interrupt"] = await fake.interrupt(child.address, { timeout: 5 });
  fake.setMachine("laptop", "connected", [{ ...owner, labels: { "pelegate.run": "r1" } }]);
  fake.setMachine("server", "unreachable");
  results["terminal.list"] = await fake.list({ all: true, labels: { "pelegate.run": "r1" } });
  let snapshot: HcStreamItem | undefined;
  const sub = fake.subscribe({ labels: { "pelegate.run": "r1" } }, (item) => {
    snapshot ??= item;
  });
  await Promise.resolve();
  sub.close();
  assert.equal(snapshot?.kind, "snapshot");
  results["events.subscribe"] = {
    seq: (snapshot as { seq: number }).seq,
    terminals: (snapshot as { terminals: HcTerminal[] }).terminals,
  };
  results["terminal.kill"] = await fake.kill(child.address);
  results["terminal.rm"] = await fake.rm(child.address);
  return { fake, results };
}

test("every request the fake receives validates against the fixture params schema", async () => {
  const { fake } = await exercise();
  const seen = new Set<string>();
  for (const call of fake.calls) {
    const validate = paramsValidator(call.method);
    assert.ok(
      validate(call.params),
      `${call.method} ${JSON.stringify(call.params)}: ${errorsOf(validate)}`,
    );
    seen.add(call.method);
  }
  assert.deepEqual(
    [...seen].sort(),
    Object.keys(PORT_METHODS).sort(),
    "a port method was not exercised",
  );
});

test("every request the real client sends validates against the fixture params schema", async () => {
  const server = await WireServer.start();
  const client = createHcClient({
    endpoint: { socketPath: server.socketPath, source: "setting", callerTerminalId: "t1" },
    env: { PELEGATE_TEST: "1" },
    clock: new FakeClock(),
    settings: DEFAULTS.hc,
  });
  try {
    const term = {
      address: "t2",
      labels: {},
      argv: ["pi"],
      cwd: "/w",
      state: "running",
      created_ms: 1,
      screen: "",
      cols: 80,
      rows: 24,
    };
    const holder = { pid: 1, instance: "i1", current: true, terminals: 0 };
    server.on("server.status", () => ({
      core: { id: "c1", name: "core" },
      version: "0.0.0",
      pid: 1,
      uptime_ms: 1,
      holders: [holder],
      live: 0,
      finished: 0,
    }));
    server.on("terminal.run", () => term);
    server.on("terminal.get", () => term);
    server.on("terminal.list", () => ({ terminals: [], hidden_finished: 0, machines: [] }));
    server.on("terminal.kill", () => term);
    server.on("terminal.rm", () => ({ removed: "t2" }));
    server.on("terminal.label", () => term);
    server.on("terminal.read", () => ({ text: "", complete: true, how: "screen" }));
    server.on("terminal.interrupt", () => ({ key: "esc", outcome: "stopped" }));
    server.on("events.subscribe", () => ({ seq: 1, terminals: [] }));
    await client.hello();
    await client.serverStatus();
    await client.run({
      argv: ["pi"],
      cwd: "/w",
      env: { A: "b" },
      labels: { "pelegate.run": "r1" },
      parent: "t1",
      outlive_parent: true,
      no_notify: true,
    });
    await client.get("t2");
    await client.list({ all: true, labels: { "pelegate.run": "r1" } });
    await client.kill("t2");
    await client.rm("t2");
    await client.label("t2", { k: "" });
    await client.read("t2", { lines: 5 });
    await client.interrupt("t2", { timeout: 5 });
    let first = false;
    const sub = client.subscribe({ labels: { "pelegate.run": "r1" } }, () => (first = true));
    await until(() => first, "the initial snapshot");
    sub.close();

    const seen = new Set<string>();
    for (const call of server.seen) {
      const validate = paramsValidator(call.method);
      assert.ok(
        validate(call.params),
        `${call.method} ${JSON.stringify(call.params)}: ${errorsOf(validate)}`,
      );
      seen.add(call.method);
    }
    assert.deepEqual([...seen].sort(), Object.keys(PORT_METHODS).sort());

    // Negative control: the same captured request with a wrong param name must fail.
    const run = server.seen.find((c) => c.method === "terminal.run")!.params as Record<
      string,
      unknown
    >;
    const { no_notify, ...rest } = run;
    const renamed = { ...rest, nonotify: no_notify };
    assert.equal(paramsValidator("terminal.run")(renamed), false, "a misspelled param is caught");
    const get = server.seen.find((c) => c.method === "terminal.get")!.params as Record<
      string,
      unknown
    >;
    assert.equal(paramsValidator("terminal.get")({ ...get, caler: "t1" }), false);
  } finally {
    await client.close();
    await server.stop();
  }
});

test("every result the fake returns validates against the fixture result schema", async () => {
  const { results } = await exercise();
  assert.deepEqual(Object.keys(results).sort(), Object.keys(PORT_METHODS).sort());
  for (const [method, result] of Object.entries(results)) {
    const validate = resultValidator(method);
    assert.ok(validate(result), `${method} ${JSON.stringify(result)}: ${errorsOf(validate)}`);
  }
});

test("a finished terminal record also validates (kill, exit and outliving children)", async () => {
  const fake = new FakeHc();
  const a = await fake.run({
    argv: ["sh"],
    cwd: "/",
    env: {},
    labels: {},
    outlive_parent: false,
    no_notify: false,
  });
  fake.exit(a.address, { exit_code: 3 });
  const validate = resultValidator("terminal.get");
  assert.ok(validate(await fake.get(a.address)), errorsOf(validate));
});

// ---- negative controls (A10) --------------------------------------------------------------

const GOOD_RUN = {
  argv: ["pi"],
  cwd: "/w",
  env: {},
  labels: {},
  outlive_parent: false,
  no_notify: true,
};

test("negative control: the request validator accepts good params and rejects malformed ones", () => {
  const run = paramsValidator("terminal.run");
  assert.ok(run(GOOD_RUN), errorsOf(run));
  assert.equal(run({ ...GOOD_RUN, argv: "pi" }), false, "argv must be an array");
  assert.equal(run({ ...GOOD_RUN, labels: { a: 1 } }), false, "label values must be strings");
  assert.equal(run({ ...GOOD_RUN, bogus: true }), false, "unknown params must be rejected");
  assert.equal(run({ ...GOOD_RUN, size: { cols: 0, rows: 24 } }), false, "size minimum is 1");
  assert.equal(paramsValidator("terminal.rm")({}), false, "terminal is required");
  assert.equal(paramsValidator("terminal.interrupt")({ terminal: "t1", timeout: "5" }), false);
});

test("negative control: the result validator rejects malformed results, also behind a $ref", async () => {
  const fake = new FakeHc();
  const t = await fake.run({
    argv: ["sh"],
    cwd: "/",
    env: {},
    labels: {},
    outlive_parent: false,
    no_notify: true,
  });
  const get = resultValidator("terminal.get");
  assert.ok(get(t), errorsOf(get));
  const { address: _drop, ...noAddress } = t;
  assert.equal(get(noAddress), false, "missing required address");
  assert.equal(get({ ...t, created_ms: "now" }), false, "created_ms must be an integer");
  assert.equal(get({ ...t, labels: { a: 1 } }), false, "label values must be strings");
  const list = resultValidator("terminal.list");
  assert.ok(list({ terminals: [t], hidden_finished: 0, machines: [] }), errorsOf(list));
  assert.equal(
    list({ terminals: [noAddress], hidden_finished: 0, machines: [] }),
    false,
    "ref'd Terminal",
  );
  assert.equal(resultValidator("terminal.rm")({ removed: 7 }), false);
});

test("negative control: the fake rejects a method absent from the fixture", async () => {
  const fake = new FakeHc();
  await assert.rejects(fake.rawCall("terminal.bogus", {}), (err: Error & { kind?: string }) => {
    assert.equal(err.name, "HcError");
    assert.equal(err.kind, "incompatible");
    assert.match(err.message, /terminal\.bogus/);
    assert.match(err.message, /hc:schema/);
    return true;
  });
  // A real fixture method the fake does not script is a different, named failure.
  await assert.rejects(
    fake.rawCall("doc.get", {}),
    (err: Error & { kind?: string }) => err.kind === "unavailable",
  );
});

test("negative control: a request the fake receives with a wrong shape would be caught", async () => {
  const fake = new FakeHc();
  await fake.run({
    argv: ["pi"],
    cwd: "/",
    env: {},
    labels: {},
    outlive_parent: false,
    no_notify: true,
  });
  const logged = fake.callsTo("terminal.run")[0]!;
  const validate = paramsValidator("terminal.run");
  assert.ok(validate(logged.params));
  assert.equal(validate({ ...logged.params, outlive_parent: "yes" }), false);
});
