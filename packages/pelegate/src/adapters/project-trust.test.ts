import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ownTrust,
  projectTrust,
  savedProjectTrust,
  untrustedProjectNotice,
} from "./project-trust.ts";

function folders(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pelegate-trust-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const inner = join(project, "inner");
  mkdirSync(agentDir);
  mkdirSync(inner, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFileSync(join(agentDir, name), JSON.stringify(value));
  return { root, agentDir, project, inner, save };
}

test("the closest saved decision counts, through a symlink too; without one nothing is trusted", (t) => {
  const f = folders(t);
  assert.equal(savedProjectTrust(f.agentDir, f.project), false);
  f.save("trust.json", { [f.project]: true });
  assert.equal(savedProjectTrust(f.agentDir, f.inner), true);
  symlinkSync(f.project, join(f.root, "link"));
  assert.equal(savedProjectTrust(f.agentDir, join(f.root, "link")), true);
  f.save("trust.json", { [f.project]: true, [f.inner]: false });
  assert.equal(savedProjectTrust(f.agentDir, f.inner), false);
});

test("defaultProjectTrust always applies only without a decision, and a broken record trusts nothing", (t) => {
  const f = folders(t);
  f.save("settings.json", { defaultProjectTrust: "always" });
  assert.equal(savedProjectTrust(f.agentDir, f.project), true);
  f.save("trust.json", { [f.project]: false });
  assert.equal(savedProjectTrust(f.agentDir, f.project), false);
  writeFileSync(join(f.agentDir, "trust.json"), "{");
  assert.equal(savedProjectTrust(f.agentDir, f.project), false);
});

test("pi's yes counts only where pi would have asked, or the user said so", (t) => {
  const f = folders(t);
  const own = (asks: boolean, argv: string[] = ["pi"], says = true) =>
    ownTrust({ agentDir: f.agentDir, cwd: f.project, argv, asks, says: () => says })();
  assert.equal(own(false), false, "a folder pi never asked about");
  assert.equal(own(true), true, "a saved or one-session yes to pi's question");
  assert.equal(own(true, ["pi"], false), false, "pi's no is final");
  for (const flag of ["--approve", "-a"]) assert.equal(own(false, ["pi", flag]), true, flag);
  assert.equal(own(false, ["pi", "--approve", "--no-approve"]), false, "the last flag");
  assert.equal(own(false, ["pi", "--", "--approve"]), false, "a prompt, not a flag");
  f.save("settings.json", { defaultProjectTrust: "always" });
  assert.equal(own(false), true);
  f.save("trust.json", { [f.project]: true });
  f.save("settings.json", {});
  assert.equal(own(false), true, "saved, for instance by /trust");
});

test("an owner's answer is for its own folder; a refusal covers the folders below it", (t) => {
  const f = folders(t);
  const owner = (own: boolean, refuses: boolean) =>
    projectTrust({
      agentDir: f.agentDir,
      cwd: f.project,
      own: () => own,
      refuses: () => refuses,
    });
  assert.equal(owner(true, false)(f.project), true);
  assert.equal(owner(true, false)(f.inner), false, "no saved decision");
  f.save("trust.json", { [f.project]: true, [f.inner]: true });
  assert.equal(owner(false, true)(f.project), false, "a saved yes does not override the no");
  assert.equal(owner(false, true)(f.inner), false, "nor does one for a folder below");
  assert.equal(owner(false, false)(f.inner), true, "control: undecided is not a refusal");
  assert.equal(owner(false, true)(f.root), false, "another folder follows the record alone");
  f.save("trust.json", { [f.root]: true });
  assert.equal(owner(false, true)(f.root), true);
});

test("the notice names an unread .pi/pelegate folder and how to allow it", (t) => {
  const f = folders(t);
  assert.equal(untrustedProjectNotice(f.project, false), undefined, "nothing there");
  mkdirSync(join(f.project, ".pi", "pelegate"), { recursive: true });
  assert.equal(untrustedProjectNotice(f.project, true), undefined);
  assert.match(
    untrustedProjectNotice(f.project, false)!,
    /\.pi\/pelegate was not loaded.*\/trust/s,
  );
});
