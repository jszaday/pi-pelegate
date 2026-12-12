// Exiting while output is still buffered truncates it: Node's stdout and stderr are asynchronous
// when they are pipes that a slow reader has filled, so `process.exit()` right after a large
// write drops the rest. A write callback fires after every earlier write has been flushed.

import type { Writable } from "node:stream";

/**
 * Resolves once everything written to `streams` so far has been flushed, or the reader has gone
 * away (EPIPE ends the write quietly). A reader that stays open and never reads waits forever.
 */
export function flushStreams(streams: readonly Writable[]): Promise<void> {
  return Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          stream.on("error", () => resolve());
          stream.write("", () => resolve());
        }),
    ),
  ).then(() => undefined);
}
