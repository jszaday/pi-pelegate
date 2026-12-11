import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeLaunchHost, nodeEndpointFs, nodeIds } from "./host.ts";

function tree(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, "#!/bin/sh\n");
  chmodSync(pi, 0o755);
  const plain = join(bin, "notexec");
  writeFileSync(plain, "");
  chmodSync(plain, 0o644);
  return { dir, bin, pi, plain };
}

test("resolveCommand finds a bare name on the owner's PATH as an absolute real path", async (t) => {
  const { dir, bin, pi } = tree(t);
  const link = join(dir, "links");
  mkdirSync(link);
  symlinkSync(pi, join(link, "pi"));
  const host = createNodeLaunchHost({ PATH: `/nonexistent:${link}:${bin}` });
  assert.equal(await host.resolveCommand("pi"), pi, "the link resolves to the real file");
  assert.equal(await host.resolveCommand(pi), pi);
});

test("resolveCommand refuses missing, non-executable and relative commands", async (t) => {
  const { bin, plain } = tree(t);
  const host = createNodeLaunchHost({ PATH: bin });
  assert.equal(await host.resolveCommand("nope"), undefined);
  assert.equal(await host.resolveCommand("notexec"), undefined);
  assert.equal(await host.resolveCommand(plain), undefined);
  assert.equal(await host.resolveCommand("bin/pi"), undefined);
  assert.equal(await host.resolveCommand(""), undefined);
  assert.equal(await createNodeLaunchHost({}).resolveCommand("pi"), undefined, "no PATH");
});

test("pathKind tells directories, files and missing paths apart", async (t) => {
  const { dir, pi } = tree(t);
  const host = createNodeLaunchHost({});
  assert.equal(await host.pathKind(dir), "directory");
  assert.equal(await host.pathKind(pi), "file");
  assert.equal(await host.pathKind(join(dir, "missing")), "missing");
});

test("the endpoint fs reader reports missing paths as undefined, not errors", (t) => {
  const { dir, pi } = tree(t);
  assert.equal(nodeEndpointFs.readText(pi), "#!/bin/sh\n");
  assert.equal(nodeEndpointFs.readText(join(dir, "x")), undefined);
  assert.equal(nodeEndpointFs.isDir(dir), true);
  assert.equal(nodeEndpointFs.isDir(pi), false);
  assert.equal(nodeEndpointFs.realpath(join(dir, "x")), undefined);
});

test("ids are lowercase v4 UUIDs", () => {
  assert.match(
    nodeIds.uuid(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("realpath resolves links and returns undefined for a missing path", async (t) => {
  const { dir, bin } = tree(t);
  const link = join(dir, "link");
  symlinkSync(bin, link);
  const host = createNodeLaunchHost({});
  assert.equal(await host.realpath(link), bin);
  assert.equal(await host.realpath(join(dir, "missing")), undefined);
  await assert.rejects(host.realpath(bin, AbortSignal.abort()));
});
