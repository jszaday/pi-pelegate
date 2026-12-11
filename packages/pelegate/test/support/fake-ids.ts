// Deterministic IdGen for tests: lowercase UUIDs numbered from 1, in issue order.

import type { IdGen } from "../../src/ports/runtime.ts";

export class FakeIds implements IdGen {
  #next = 1;
  readonly issued: string[] = [];

  /** `00000000-0000-4000-8000-000000000001`, then ...002, and so on. */
  uuid(): string {
    const id = `00000000-0000-4000-8000-${String(this.#next++).padStart(12, "0")}`;
    this.issued.push(id);
    return id;
  }
}
