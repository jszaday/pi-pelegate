import assert from "node:assert/strict";
import test from "node:test";
import { launchModel } from "./launch-args.ts";

test("the launch model is the last --model in argv, in either spelling", () => {
  assert.equal(launchModel(["pi", "--model", "a/b", "--x"]), "a/b");
  assert.equal(launchModel(["pi", "--model=a/b", "--model", "c/d"]), "c/d");
  assert.equal(launchModel(["pi", "--model", "a/b", "--model=c/d"]), "c/d");
  assert.equal(launchModel(["pi", "--model"]), undefined);
  assert.equal(launchModel(["pi"]), undefined);
});
