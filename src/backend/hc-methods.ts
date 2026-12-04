// The runtime list of hc methods pelegate calls (amendment P1). `HcMethodMap` in ports/hc.ts is the
// single type-level source; the table below must name every key of it, which `satisfies` enforces,
// so adding a method to the map without listing it here fails the typecheck.

import type { HcMethodMap, HcMethodName } from "../ports/hc.ts";

const METHOD_TABLE = {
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
} as const satisfies Record<keyof HcMethodMap, true>;

/** Every method the client calls; `hello` asserts that the core lists all of them. */
export const HC_METHODS: readonly HcMethodName[] = Object.keys(METHOD_TABLE) as HcMethodName[];
