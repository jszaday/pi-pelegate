// The dependencies every service takes. Services extend this with their own ports (hc, stores,
// notifier, ...) in their own deps interface.

import type { Clock, IdGen, Logger, SelfIdentity } from "../../ports/runtime.ts";
import type { TraceSink } from "../../ports/trace.ts";
import type { Settings } from "../../settings/schema.ts";

export interface CommonDeps {
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  trace: TraceSink;
  settings: Settings;
  identity: SelfIdentity;
  /** The running package's version; written into bootstraps and compared by children (R12). */
  pelegateVersion: string;
}
