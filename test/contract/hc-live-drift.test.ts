// Opt-in drift check: diff `hc schema` from an isolated session against the vendored fixture.
// Run with: HC_SESSION=pelegate-drift XDG_RUNTIME_DIR="$(mktemp -d)" PELEGATE_LIVE_HC=1 npm test
// The helper refuses to run outside an isolated session (see scripts/refresh-hc-schema.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { FIXTURE_PATH, assertIsolated, captureHcSchema } from "../../scripts/refresh-hc-schema.ts";

const live = process.env.PELEGATE_LIVE_HC === "1";

test(
  "live hc schema matches the vendored fixture",
  {
    skip: live
      ? false
      : "PELEGATE_LIVE_HC=1 not set; opt-in because it starts a real (isolated) hc core",
  },
  () => {
    const actual = JSON.parse(captureHcSchema());
    const vendored = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    const names = (doc: { methods: { name: string }[] }) => doc.methods.map((m) => m.name);
    assert.deepEqual(
      names(actual),
      names(vendored),
      "method list drifted; run `npm run hc:schema`",
    );
    assert.deepEqual(
      actual,
      vendored,
      "schema drifted; run `npm run hc:schema` and review the diff",
    );
  },
);

test("negative control: the isolation guard refuses a real or unset session", () => {
  assert.throws(() => assertIsolated({}), /HC_SESSION/);
  assert.throws(
    () => assertIsolated({ HC_SESSION: "default", XDG_RUNTIME_DIR: "/tmp/x" }),
    /HC_SESSION/,
  );
  assert.throws(() => assertIsolated({ HC_SESSION: "s" }), /XDG_RUNTIME_DIR/);
  assert.throws(
    () => assertIsolated({ HC_SESSION: "s", XDG_RUNTIME_DIR: "/run/user/1000" }),
    /outside/,
  );
  assert.doesNotThrow(() => assertIsolated({ HC_SESSION: "s", XDG_RUNTIME_DIR: `${tmpdir()}/x` }));
});
