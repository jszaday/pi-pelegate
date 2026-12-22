import { deepEqual } from "node:assert/strict";
import { test } from "node:test";
import { HC_METHODS } from "./hc-methods.ts";

test("HC_METHODS lists every HcMethodMap key once, hello first", () => {
  equalSet(HC_METHODS, [
    "hello",
    "server.status",
    "terminal.run",
    "terminal.get",
    "terminal.list",
    "terminal.kill",
    "terminal.rm",
    "terminal.label",
    "terminal.read",
    "terminal.interrupt",
    "events.subscribe",
  ]);
  deepEqual(HC_METHODS[0], "hello");
});

function equalSet(actual: readonly string[], expected: readonly string[]): void {
  deepEqual([...actual].sort(), [...expected].sort());
  deepEqual(new Set(actual).size, actual.length);
}
