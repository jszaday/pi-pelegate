// Child process for journal-writer-crash.test.ts. argv[2] is a JSON job:
//   { mode: "clean", dataRoot, count }                       announce `count` notices, close, report
//   { mode: "torn", dataRoot, after }                        after `after` notices write only a prefix of the next frame, then block
//   { mode: "unannounced", dataRoot }                        append a store record; block before its notice is written
//   { mode: "rotate", dataRoot, blockAt }                    announce until a rotation reaches the step, then block
// Blocking means: print "reached <label> appended=<n>" synchronously, then wait until the parent
// kills this process (a 60 s failsafe exits it anyway). The real file system is used throughout.

import { writeSync } from "node:fs";
import { join } from "node:path";
// pelegate-real-time: a real writer process that the parent kills; no result depends on what its clock reads
import { createNodeClock } from "../../../src/adapters/node-clock.ts";
import { nodeJournalFs, type JournalFs } from "../../../src/journal/fs.ts";
import { KINDS } from "../../../src/kinds/registry.ts";
import type { MailboxChange } from "../../../src/ports/store.ts";
import { createJournalNotifier } from "../../../src/store/journal-notifier.ts";
import { FileMailboxStore } from "../../../src/store/mailbox.ts";
import { request, settingsWith } from "../../support/store-fixtures.ts";

type Job =
  | { mode: "clean"; dataRoot: string; count: number }
  | { mode: "torn"; dataRoot: string; after: number }
  | { mode: "unannounced"; dataRoot: string }
  | {
      mode: "rotate";
      dataRoot: string;
      blockAt: "after-temp" | "after-link" | "before-adopt";
    };

// `node --test` with no file arguments loads this helper directly with no job: do nothing then.
if (process.argv[2] === undefined) process.exit(0);
const job = JSON.parse(process.argv[2]) as Job;

const STDOUT_FD = 1; // pelegate-protocol: POSIX standard output, written synchronously so the line is out before a kill
const FAILSAFE_MS = 60000; // a worker whose parent never kills it must not outlive the test run
const TORN_PREFIX_BYTES = 7; // a prefix shorter than a frame prefix (10 bytes): magic, length and part of the CRC
const MAILBOX = "0123456789abcdef0123456789abcdef";
const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
let appended = 0;

function block(label: string): never {
  writeSync(STDOUT_FD, `reached ${label} appended=${appended}\n`);
  // pelegate-real-time: blocks until the parent kills it; the 60 s failsafe is longer than the test timeout, so it cannot fire in a passing test
  Atomics.wait(sleeper, 0, 0, FAILSAFE_MS);
  process.exit(3);
}

const real = nodeJournalFs;
const fs: JournalFs = {
  ...real,
  write: (fd, data) => {
    if (job.mode === "torn" && appended === job.after) {
      real.write(fd, data.subarray(0, TORN_PREFIX_BYTES));
      block("torn");
    }
    return real.write(fd, data);
  },
  link: (from, to) => {
    if (job.mode === "rotate" && job.blockAt === "after-temp" && to.endsWith("000000000002.seg"))
      block("after-temp");
    real.link(from, to);
  },
  unlink: (path) => {
    if (
      job.mode === "rotate" &&
      job.blockAt === "after-link" &&
      path.endsWith("000000000002.seg.tmp")
    )
      block("after-link");
    real.unlink(path);
  },
  openAppend: (path) => {
    if (
      job.mode === "rotate" &&
      job.blockAt === "before-adopt" &&
      path.endsWith("000000000002.seg")
    )
      block("before-adopt");
    return real.openAppend(path);
  },
};

const settings = settingsWith({
  journal: { segmentMaxBytes: 65536, retainedSegments: 64 } as never,
});
const clock = createNodeClock();
const notifier = createJournalNotifier({
  dataRoot: job.dataRoot,
  settings: () => settings,
  clock,
  host: () => ({ ok: true, hostId: "host-a", hostname: "crash-host" }),
  runId: () => crypto.randomUUID(),
  pid: process.pid,
  version: "crash-test",
  fs,
  schedule: (fn) => fn(),
});

const notice = (seq: number): MailboxChange => ({
  kind: "record",
  mailbox: join(job.dataRoot, "mailboxes", MAILBOX),
  recordKind: "to-child",
  seq,
});

const MAX_NOTICES = 5000; // a rotation is reached after about 650 notices of this size
if (job.mode === "unannounced") {
  const store = new FileMailboxStore({
    mailboxRoot: join(job.dataRoot, "mailboxes"),
    peersRoot: join(job.dataRoot, "peers"),
    locksDir: join(job.dataRoot, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    notices: {
      announce() {
        block("before-notice");
      },
    },
  });
  await store.append(store.locate("scope-session", "worker"), "request", request(1));
} else {
  const total = job.mode === "clean" ? job.count : MAX_NOTICES;
  for (let i = 1; i <= total; i++) {
    notifier.announce(notice(i));
    appended = notifier.stats().written;
  }
  notifier.close();
  writeSync(STDOUT_FD, `done appended=${appended}\n`);
}
