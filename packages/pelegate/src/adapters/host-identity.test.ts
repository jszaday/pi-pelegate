import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HOST_ID_RULE } from "../journal/format.ts";
import { waitFor } from "../../test/support/wait.ts";
import { resolveHostIdentity, type HostIdentityResult } from "./host-identity.ts";

const MODE_BITS = 0o777;
const ID_RE = /^[0-9a-f]{32}$/;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const CHILD = new URL("./host-identity-child.fixture.ts", import.meta.url).pathname;
const RACERS = 8;

function withHome(fn: (home: string, stateDir: string) => void | Promise<void>) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "pelegate-host-"));
    try {
      await fn(home, join(home, ".local", "state", "pelegate"));
    } finally {
      try {
        chmodSync(join(home, ".local", "state", "pelegate"), 0o700);
      } catch {
        // not created, or already removable
      }
      rmSync(home, { recursive: true, force: true });
    }
  };
}

function stateFiles(stateDir: string): string[] {
  return readdirSync(stateDir);
}

function hostFile(stateDir: string): string {
  const files = stateFiles(stateDir).filter((f) => f.startsWith("host-") && f.endsWith(".json"));
  assert.equal(files.length, 1);
  return join(stateDir, files[0]!);
}

function failure(result: HostIdentityResult): { cause: string; message: string } {
  assert.equal(result.ok, false);
  return result as { ok: false; cause: string; message: string };
}

test(
  "host identity: created on first call with private modes, stable on the second",
  withHome((home, dir) => {
    const first = resolveHostIdentity({}, "alpha", home);
    assert.ok(first.ok);
    assert.match(first.hostId, ID_RE);
    assert.equal(first.source, "created");
    assert.equal(statSync(dir).mode & MODE_BITS, 0o700);
    const file = hostFile(dir);
    assert.equal(statSync(file).mode & MODE_BITS, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      hostId: first.hostId,
      hostname: "alpha",
    });
    const second = resolveHostIdentity({}, "alpha", home);
    assert.deepEqual(second, { ok: true, hostId: first.hostId, source: "file" });
    assert.equal(stateFiles(dir).length, 1, "no temporary name is left");
  }),
);

test(
  "host identity: two hostnames sharing one home get different identifiers",
  withHome((home, dir) => {
    const a = resolveHostIdentity({}, "alpha", home);
    const b = resolveHostIdentity({}, "beta", home);
    assert.ok(a.ok && b.ok);
    assert.notEqual(a.hostId, b.hostId);
    assert.equal(stateFiles(dir).length, 2);
  }),
);

test(
  "host identity: the same hostname on a shared home shares one identifier (known limit)",
  withHome((home) => {
    const a = resolveHostIdentity({}, "alpha", home);
    const b = resolveHostIdentity({}, "alpha", home);
    assert.ok(a.ok && b.ok);
    assert.equal(a.hostId, b.hostId);
  }),
);

test(
  "host identity: a creation race of real processes agrees on one identifier and leaves no temporary file",
  withHome(async (home, dir) => {
    // Every racer writes `ready-<n>` once loaded and waits for `go`, so the race starts only when all
    // are waiting, however late a loaded machine starts one.
    const gateDir = mkdtempSync(join(tmpdir(), "pelegate-host-gate-"));
    const gate = join(gateDir, "go");
    const children: ChildProcess[] = [];
    const exited: string[] = [];
    const runs = Array.from(
      { length: RACERS },
      (_, i) =>
        new Promise<HostIdentityResult>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [CHILD, home, "racehost", join(gateDir, `ready-${i}`), gate],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          children.push(child);
          let out = "";
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) {
              exited.push(`racer ${i} exited ${code}`);
              reject(new Error(`racer exited ${code}`));
            } else resolve(JSON.parse(out) as HostIdentityResult);
          });
        }),
    );
    for (const run of runs) run.catch(() => undefined); // reported once, below
    try {
      await waitFor(
        () =>
          exited.length > 0 ||
          Array.from({ length: RACERS }, (_, i) => join(gateDir, `ready-${i}`)).every((f) =>
            existsSync(f),
          ),
        { what: `all ${RACERS} racers to be ready at the gate` },
      );
      assert.deepEqual(exited, [], "a racer died before the gate opened");
      writeFileSync(gate, "");
    } catch (error) {
      for (const child of children) child.kill("SIGKILL");
      rmSync(gateDir, { recursive: true, force: true });
      throw error;
    }
    const results = await Promise.all(runs);
    rmSync(gateDir, { recursive: true, force: true }); // after the racers exit: they poll for the gate file
    const ids = new Set<string>();
    for (const r of results) {
      assert.ok(r.ok, JSON.stringify(r));
      ids.add(r.hostId);
    }
    assert.equal(ids.size, 1);
    assert.ok(results.some((r) => r.ok && r.source === "created"));
    assert.equal(stateFiles(dir).length, 1, "only the final file remains");
    assert.equal(JSON.parse(readFileSync(hostFile(dir), "utf8")).hostId, [...ids][0]);
  }),
);

const BAD_ID = "z".repeat(32);
const GOOD_ID = "a".repeat(32);
const BAD_FILES: Array<[string, string, string]> = [
  ["malformed JSON", "{not json", "malformed"],
  ["extra field", JSON.stringify({ hostId: GOOD_ID, hostname: "alpha", extra: 1 }), "malformed"],
  ["missing field", JSON.stringify({ hostId: GOOD_ID }), "malformed"],
  ["bad hostId shape", JSON.stringify({ hostId: BAD_ID, hostname: "alpha" }), "malformed"],
  [
    "hostname mismatch",
    JSON.stringify({ hostId: GOOD_ID, hostname: "other" }),
    "hostname mismatch",
  ],
];
for (const [name, content, cause] of BAD_FILES) {
  test(
    `host identity: ${name} is unavailable and the file is left byte-identical`,
    withHome((home, dir) => {
      assert.ok(resolveHostIdentity({}, "alpha", home).ok);
      const file = hostFile(dir);
      writeFileSync(file, content);
      const r = failure(resolveHostIdentity({}, "alpha", home));
      assert.ok(r.cause.includes(cause), r.cause);
      assert.equal(
        r.message,
        `journal host identifier unavailable (${r.cause}); remove ${file} or set PELEGATE_HOST_ID`,
      );
      assert.equal(readFileSync(file, "utf8"), content);
      assert.equal(stateFiles(dir).length, 1);
    }),
  );
}

test(
  "host identity: an unreadable state file is unavailable",
  { skip: isRoot ? "running as root: chmod 000 does not block reads" : false },
  withHome((home, dir) => {
    assert.ok(resolveHostIdentity({}, "alpha", home).ok);
    const file = hostFile(dir);
    chmodSync(file, 0o000);
    const r = failure(resolveHostIdentity({}, "alpha", home));
    assert.ok(r.cause.includes("unreadable"), r.cause);
    assert.equal(
      r.message,
      `journal host identifier unavailable (${r.cause}); make the state directory writable or set PELEGATE_HOST_ID`,
    );
    chmodSync(file, 0o600);
  }),
);

test(
  "host identity: an unwritable state directory is unavailable",
  { skip: isRoot ? "running as root: chmod 500 does not block writes" : false },
  withHome((home, dir) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o500);
    const r = failure(resolveHostIdentity({}, "alpha", home));
    assert.ok(r.cause.includes("EACCES"), r.cause);
    assert.ok(r.message.endsWith("; make the state directory writable or set PELEGATE_HOST_ID"));
    chmodSync(dir, 0o700);
    assert.equal(stateFiles(dir).length, 0);
  }),
);

test(
  "host identity: a state file path blocked by a file is unreadable with ENOTDIR",
  withHome((home) => {
    writeFileSync(join(home, ".local"), "a file where the directory belongs");
    const r = failure(resolveHostIdentity({}, "alpha", home));
    assert.equal(r.cause, "state file unreadable (ENOTDIR)");
    assert.ok(r.message.endsWith("; make the state directory writable or set PELEGATE_HOST_ID"));
  }),
);

test(
  "host identity: a state directory that cannot be created is unavailable with EACCES",
  { skip: isRoot ? "running as root: chmod 500 does not block mkdir" : false },
  withHome((home) => {
    const parent = join(home, ".local", "state");
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0o500);
    try {
      const r = failure(resolveHostIdentity({}, "alpha", home));
      assert.equal(r.cause, "state directory cannot be created (EACCES)");
      assert.ok(r.message.endsWith("; make the state directory writable or set PELEGATE_HOST_ID"));
    } finally {
      chmodSync(parent, 0o700);
    }
  }),
);

test(
  "host identity: losing the link race reads back the winner's identifier and leaves no temporary file",
  withHome((home, dir) => {
    const winnerId = "b".repeat(32);
    const r = resolveHostIdentity({}, "alpha", home, {
      beforeLink: () => {
        const name =
          "host-" + createHash("sha256").update("alpha").digest("hex").slice(0, 16) + ".json";
        writeFileSync(join(dir, name), JSON.stringify({ hostId: winnerId, hostname: "alpha" }));
      },
    });
    assert.deepEqual(r, { ok: true, hostId: winnerId, source: "raced" });
    assert.equal(stateFiles(dir).length, 1);
  }),
);

test(
  "host identity: a winner that is not a readable file at the final name names the remove action",
  withHome((home, dir) => {
    const r = failure(
      resolveHostIdentity({}, "alpha", home, {
        beforeLink: () => {
          const name =
            "host-" + createHash("sha256").update("alpha").digest("hex").slice(0, 16) + ".json";
          symlinkSync(join(dir, "nowhere"), join(dir, name));
        },
      }),
    );
    assert.equal(r.cause, "state file vanished during creation");
    assert.match(r.message, /; remove .*host-[0-9a-f]{16}\.json or set PELEGATE_HOST_ID$/);
    assert.equal(stateFiles(dir).length, 1, "only the dangling link remains");
  }),
);

test(
  "host identity: a valid override is used and no state file is created",
  withHome((home) => {
    const r = resolveHostIdentity({ PELEGATE_HOST_ID: "fleet-a.1_x" }, "alpha", home);
    assert.deepEqual(r, { ok: true, hostId: "fleet-a.1_x", source: "env" });
    assert.deepEqual(readdirSync(home), []);
  }),
);

test(
  "host identity: a 64-character override is accepted",
  withHome((home) => {
    const id = "a".repeat(64);
    assert.deepEqual(resolveHostIdentity({ PELEGATE_HOST_ID: id }, "alpha", home), {
      ok: true,
      hostId: id,
      source: "env",
    });
  }),
);

for (const bad of ["", "../x", "a/b", "a".repeat(65), "-x", ".x"]) {
  test(
    `host identity: override ${JSON.stringify(bad.length > 20 ? "65 chars" : bad)} is refused without falling back to the file`,
    withHome((home) => {
      assert.ok(resolveHostIdentity({}, "alpha", home).ok);
      const r = failure(resolveHostIdentity({ PELEGATE_HOST_ID: bad }, "alpha", home));
      assert.ok(r.cause.includes("PELEGATE_HOST_ID"), r.cause);
      assert.ok(r.message.includes("1 to 64 characters"), r.message);
      assert.equal(
        r.message,
        `journal host identifier unavailable (${r.cause}); set PELEGATE_HOST_ID to a value that ${HOST_ID_RULE}`,
      );
    }),
  );
}

test(
  "host identity: XDG_STATE_HOME is used when absolute and ignored when relative or empty",
  withHome((home, dir) => {
    const xdg = join(home, "xdg");
    const used = resolveHostIdentity({ XDG_STATE_HOME: xdg }, "alpha", home);
    assert.ok(used.ok);
    assert.equal(readdirSync(join(xdg, "pelegate")).length, 1);
    for (const [rel, name] of [
      ["relative/state", "beta"],
      ["", "gamma"],
    ] as const) {
      const r = resolveHostIdentity({ XDG_STATE_HOME: rel }, name, home);
      assert.ok(r.ok);
    }
    assert.equal(stateFiles(dir).length, 2, "both fell back to <home>/.local/state");
    assert.deepEqual(readdirSync(home).sort(), [".local", "xdg"]);
  }),
);

for (const [name, content] of [
  ["an empty file", ""],
  ["a torn file", '{"hostId":"aaaaaaaa'],
] as const) {
  test(
    `host identity: ${name} is malformed, and after removal the next call creates a fresh identifier`,
    withHome((home, dir) => {
      const first = resolveHostIdentity({}, "alpha", home);
      assert.ok(first.ok);
      const file = hostFile(dir);
      writeFileSync(file, content);
      const r = failure(resolveHostIdentity({}, "alpha", home));
      assert.ok(r.cause.includes("malformed"), r.cause);
      assert.ok(r.message.endsWith(`; remove ${file} or set PELEGATE_HOST_ID`));
      rmSync(file);
      const next = resolveHostIdentity({}, "alpha", home);
      assert.ok(next.ok);
      assert.equal(next.source, "created");
      assert.notEqual(next.hostId, first.hostId);
    }),
  );
}

test(
  "host identity: an empty XDG_STATE_HOME falls back to <home>/.local/state",
  withHome((home, dir) => {
    const r = resolveHostIdentity({ XDG_STATE_HOME: "" }, "alpha", home);
    assert.ok(r.ok);
    assert.equal(stateFiles(dir).length, 1);
  }),
);
