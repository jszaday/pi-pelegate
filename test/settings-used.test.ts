import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FIELDS } from "../packages/pelegate/src/settings/schema.ts";

// TODO(#482): the trace settings land before the code that reads them. The list is exact, so the change
// that first names one of these has to remove it here; delete the list once it is empty.
const NOT_YET_USED = [
  "trace.flushMs",
  "trace.batchMax",
  "trace.bufferMax",
  "trace.fileMaxBytes",
  "trace.filesPerProcess",
  "trace.maxAgeMs",
  "trace.sweepMs",
  "trace.keptMax",
  "trace.keepPasses",
  "trace.keepMarginMs",
  "trace.bootToleranceMs",
];

// Every documented setting must be named somewhere outside the settings module, or changing it does
// nothing and says nothing (#408). A name is only a hint of a use: a setting named only by code that never
// runs, or by an unrelated identifier, still passes.
test("every setting is named by product code", () => {
  const root = fileURLToPath(new URL("../packages", import.meta.url));
  const source = ["pelegate", "pi-pelegate"]
    .flatMap((name) =>
      readdirSync(join(root, name, "src"), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
        .filter((file) => !(name === "pelegate" && file.startsWith("settings")))
        .map((file) => readFileSync(join(root, name, "src", file), "utf8"))
        .map((text) => text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")),
    )
    .join("\n");
  const words = new Set(source.match(/\w+/g));
  assert.deepEqual(
    FIELDS.filter((field) => !words.has(field.name)).map((field) => field.key),
    NOT_YET_USED,
  );
});
