# Mailbox change journal: design

Status: design draft, evidence in progress. Issue: #243. Every number not yet measured is written as `TBD: <probe or baseline cell>, expected <estimate and basis>`; follow-up commits replace each placeholder with the measured value and keep the expectation beside it, so a reader can see where a result surprised us. Nothing in this document is built.

## 1. Summary

**Problem.** Each pelegate session learns that something changed by walking the mailbox tree and comparing what it finds with what it saw last time. On a local disk `fs.watch` hides most of that cost. Where watch events are unreliable or absent, such as network filesystems, discovery falls back to the poll, and the poll repeats the walk (`FileMailboxStore#observe`, `#scopedSignature`). The walk is metadata work: it lists and stats, and it grows with the number of mailboxes in the data root and with retained records inside each mailbox, not with new activity. A reload after any change then reads and parses every `state.json` in scope (#211). An owner runs two such watchers (status tracker and owner watcher). Agent trees are getting larger and longer-lived, so the cost grows in the direction we are heading.

**Recommendation.** Keep the mailbox files as the only source of truth and add an advisory, append-only change journal beside them, one journal per writer host. Every writer that changes a record or state appends a small notice after the change is durable. Every reader keeps a cursor per journal file, reads only the bytes after it, and re-reads only what the notices name. A periodic reconciliation scan (today's full walk, kept as the backstop) runs at a much longer interval than today's poll, so a lost, torn or missing notice costs latency, never a message. One journal per host removes the one thing we cannot assume on a network filesystem, atomic append across clients; within a host, one file series per process is provisional. The journal is a new top-level directory that older builds never read, so it rolls back to a no-op.

**Terms.** A _series_ is the files of one writer process; a _segment_ is one numbered file in a series; an _epoch_ identifies one journal generation, and offsets mean something only within one epoch; a _notice_ is one journal record; the _reconcile scan_ is the full walk used as the backstop.

**Order of work.** The design is a ladder (section 6). Its first step needs no journal: it fixes the cheapest filed cost drivers (#183, #175, #211). The journal then arrives in shadow mode, written and compared with the walk but trusted by nothing.

**Status.** Probe 4 (rotation and crash recovery) has run and partly retires the rotation question. Probes 1, 2, 3 and 5 and the discovery baseline are pending; sections that depend on them carry placeholders, a provisional answer and the result that would overturn it.

## 2. Uncertainty ledger

Unknowns are ranked by how much their answer could change the design. Each is retired (measured), partly retired, scheduled (cheapest experiment, and the decision each plausible result leads to) or accepted (why carrying it is safe). The probes are scripts under `scripts/bench/journal/`, committed with the bench scripts: probe 1 compares a journal tail pass with the tree walk, probe 2 appends concurrently (including an emulated non-atomic network append), probe 3 tests an append lock, probe 4 covers rotation and crash recovery, probe 5 tests per-scope marker files. The discovery baseline is a grid over mailbox count, retained records per mailbox and injected per-call metadata delay (0, 0.2 and 1 ms); its questions are numbered 1 to 6: cost against retained records, against mailbox count, which part dominates, slope against delay, directory mtimes per write kind, and watch-handle counts. Network behaviour is emulated by the delay, not measured (row 8).

**1. What dominates a discovery pass.** Scheduled, baseline questions 1 to 3. Two costs are separate. The poll's signature walk is metadata only: it lists the root, stats each in-scope `state.json` and, with `content`, lists each kind directory and stats every retained record, `.seq` and `processed-*` file; it never parses. Parsing happens on reload and scan, which read and validate `state.json` for every mailbox in scope, and in record listings above a cursor. If signature metadata calls dominate wall time at 0.2 and 1 ms delay, the journal's first job is to remove the walk. If reload parsing dominates, step 1's changed-set reload and then the journal's notices matter more than the poll. If cost is flat in retained records, today's signatures already hide history and the journal only has to cover the directory walk. Expected: the signature walk dominates under delay (linear in retained records, twice per owner), and reload parsing dominates zero-delay CPU on busy trees.

**2. Tail-read cost against the walk.** Scheduled, probe 1. A tail pass is one readdir per host directory plus an open and `fstat` (or just `fstat` on a held descriptor) per live series, and a read only when bytes were added. If that is flat in journal size and linear in new entries while the walk grows with directory count, the direction stands. If a held-descriptor tail and a reopen-per-poll tail differ by more than about three times at 1 ms, readers hold descriptors and reopen on `ESTALE`. If `readdir(root)` plus one `stat` per directory is within twice the tail cost, the directory-mtime alternative stays as a component. Expected: TBD: probe 1, expected a few metadata calls per live series plus one per host regardless of tree size, since an idle pass reads nothing.

**3. Record loss under concurrent append.** Scheduled, probes 2 and 3. Across hosts the answer is by construction: `open(2)` warns `O_APPEND` may corrupt files on NFS with several appending clients [1], and NFS has no append operation [2], so one journal per host is the recommended layout. Within a host: if emulated non-atomic append loses a few percent or more under burst, processes need separate series or a lock; under about one percent at paced rates with the reconcile scan covering it, a shared host file could stay; a lock must give zero loss at under about three times plain append cost, and a stopped holder resumed after a steal must not lose records, or the lock cannot be the only guarantee. Provisional: one series per process (section 5.3).

**4. Directory-mtime short-circuits.** Scheduled, baseline question 5, largely settled by construction. Replacing `state.json` by rename moves the mailbox directory's mtime but not the root's, so a root check cannot see state writes, and a per-mailbox check is the linear stat cost we want to remove. Network clients cache directory attributes for 30 to 60 s by default [3].

**5. Rotation and compaction ownership.** Partly retired by probe 4. It crashed a rotating writer after each step and let a second writer and a partly caught-up reader continue: with a reader that steps to the next segment when it exists, nothing was lost at any crash point; two writers rotating one segment lost nothing; an offset in a deleted segment was flagged as a gap; a journal replaced by a new epoch lost 4 of 12 notices silently without the epoch check and none with it. Probe 4 did not cover the order of the reader's checks (a notice appended just before the next segment appears was missed in the straggler case, 2 of 5), per-process series, or a network filesystem. Section 5.5 specifies the rotation-safe reader order; an interleaving test is scheduled in step 2.

**6. Detecting a live older writer.** Accepted, with a scheduled cross-version test. Older builds cannot announce themselves, so liveness is inferred from an unannounced-change rule defined in section 7.2, a presence registry and foreign lock owners, plus a quiet window. The inference can be wrong; the safety net is the reconcile scan, so the worst case is bounded staleness (section 5.6), never loss. A real 0.4.0 build writing during journal mode is the test; an old write undiscovered past the bound overturns mixed mode.

**7. Per-scope markers.** Scheduled, probe 5. If a stat of N markers costs N calls, markers cut a constant factor and stay linear in scopes; if a same-size marker misses a second write in one mtime tick, it needs a counter in its content, which makes it a small journal.

**8. Network behaviour is emulated.** Accepted. Counters (metadata calls per pass) are deterministic; baseline question 4 checks wall time against `cpu + calls x delay`. Reopen when a pass on a real network mount differs from the prediction by more than the larger of the two runs' noise.

**9. Cold start is not helped.** Accepted. The journal removes the steady-state walk; cold start needs the scope index or #206 (section 9).

**10. SQLite.** Rejected without a probe, because its locking is documented as unreliable on network filesystems [4][5] (section 4).

## 3. Today's discovery

Costs below are from reading the 0.4.0 code; none is measured yet, and each names the baseline cell that will measure it.

**The poll tick (metadata only).** `watchAll` attaches `fs.watch` handles on the root, each in-scope mailbox and, with `content`, each kind directory. A watch event or the fallback timer runs `check()`: `#scopedSignature` lists the root (cached while its mtime is unchanged and younger than `mailbox.rootRelistMaxMs`, 60 s), stats `state.json` of every in-scope or unknown mailbox and, with `content`, lists each kind directory and stats every retained record. Nothing is parsed. Both of an owner's watchers use `content`, so a tick costs the walk twice. The timer starts at `mailbox.watchFallbackPollMs` (1 s) and doubles per quiet tick to `mailbox.watchFallbackPollMaxMs` (10 s), except that one non-ENOENT watch error pins it at the base for the session (#183). Drivers: mailbox count, retained records, watcher count. Baseline: TBD: baseline questions 1 and 2, expected linear in retained records for the content signature and flat in foreign mailboxes once scopes are learned.

**Scans and the status reload (reads and parses).** `scan` lists the root, stats each in-scope directory, then reads and validates `state.json` for each, newest first; `cached: true` skips the read for a state older than 2 s within `mailbox.stateCacheMaxMs`. `StatusTracker` reloads the whole scope after any store change (coalesced by `ui.statusReloadCoalesceMs`, 50 ms) and every `health.staleScanMs` (30 s); one change costs a parse per in-scope mailbox (#211). Baseline: TBD: baseline question 2, status-reload cell, expected linear in own-scope mailbox count per event, since every event schedules a reload.

**Per-record readers.** `OwnerWatcher#sync` runs a scoped scan, then lists each mailbox's owner-bound kinds after an in-memory cursor. `ChildRuntime#pass` lists every retained owner-to-child record with no cursor on each tick and each `mailbox.childRetryMs` (250 ms) while work is pending (#175). `PeerService` drains an inbox after a cursor but holds the whole unprocessed listing (#194). Baseline: TBD: baseline question 1, expected linear in retained records for the child pass, flat for the owner's cursor listing apart from the directory listing.

**Cold start.** A new session reads `state.json` of every directory whose scope it does not know and persists what it learns in `mailbox-scope-index.json` (#206). Baseline: TBD: baseline question 2, cold cell, expected linear in whole-root mailbox count on the first pass only.

**Writers.** Owner sessions, child sessions, the experimental Claude Code integration and peer sessions write. Record and state writes pass through four store methods plus the removal methods (`remove`, `retire`, `delete`, `reset`) and quarantine; the retention sweeps use the same methods, so a newer build's sweep is announced and only an older build's is not. The highest-frequency writer is a working child's `state.json` rewrite, at most once per `ui.presentationMinIntervalMs` (2 s): about one notice per two seconds per working child plus one per message. Baseline: TBD: baseline question 6, expected one watch handle per in-scope mailbox plus one per kind directory.

## 4. Alternatives compared

"Without watch events" means correctness when the poll is the only detector, which is the case this issue exists for.

|                                 | Steady-state cost scaling                          | Correct without watch events                       | Network-filesystem behaviour                                                                 | Migration cost                                         | Red-line fit                                                                    |
| ------------------------------- | -------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Change journal (recommended)    | New notices plus one open and stat per live series | Yes, by tailing; the reconcile scan covers loss    | Reads hold up (open revalidates); append is the weak point, avoided by one appender per file | New directory, no layout change, rolls back to a no-op | Records stay the only transport (3); settings for bounds (6); no dependency (7) |
| Per-scope markers               | One stat per scope; linear in scopes               | Yes, if the counter changes size or content        | Stat results lag by the attribute-cache window                                               | One new file per scope, additive                       | Fits, but cannot say which mailbox changed                                      |
| Directory-mtime short-circuits  | One stat per directory watched                     | Only within the cache window and mtime granularity | Stale 30 to 60 s by default on NFS                                                           | None                                                   | Fits                                                                            |
| Smarter poll (#211, #183, #175) | Still walks; fewer redundant reads                 | Yes, unchanged                                     | Unchanged walk, fewer reads                                                                  | None                                                   | Fits                                                                            |
| SQLite (`node:sqlite`)          | Index lookups; no walk                             | Yes                                                | Locking and WAL unreliable or unusable across hosts                                          | Replaces or duplicates the file store                  | Breaks "mailbox is the transport" if it becomes truth; API experimental         |

**The change journal** is chosen. It is the only approach whose steady-state cost follows activity instead of tree size, it names the mailbox and record that changed (which #211 and #175 want), and the reconcile scan keeps correctness independent of it. Prior art is mature: Maildir publishes by atomic rename with unique names and no locks [10]; git's reftable uses immutable checksummed segments with compaction [11]; watchman's clock identifiers give a monotonic cursor and a fresh-instance signal that maps to our gap-and-rescan rule [12]; log-structured stores such as Kafka use per-record checksums, offsets as cursors and whole-segment retention (background knowledge, not fetched). The risk is append semantics on network filesystems (section 5.3).

**Per-scope markers** are kept as a component only. A counter per scope says something in the scope changed, not what, so the reload still walks the scope. Probe 5 decides whether a marker could replace the per-series tail target; we expect not, because every child would write the scope's marker on every state change, which concentrates the concurrent-write problem the per-process layout avoids.

**Directory-mtime short-circuits** are rejected as the mechanism and kept as an optional guard in the reconcile scan. They cannot see state writes at the root, inherit the 2 s distrust window the store already applies, and on network mounts `acdirmin` 30 s and `acdirmax` 60 s [3] let "unchanged" hide new entries that long. A short-circuit may skip a re-read only on mtime, size and inode together.

**A smarter poll** is kept and shipped first, since it is independent and each part pays alone: back the poll off again after a watch error (#183), give the child pass a cursor (#175), and carry changed mailbox names from the signature into the reload (#211). These fix redundant reads, not the walk, because the signature that names the changed mailbox is itself built by walking; that is the gap the journal fills.

**SQLite** is rejected. `node:sqlite` is built in, loads without a flag from Node 22.13, and is not an npm dependency, but its documentation still lists it as experimental (a release candidate only on newer lines) [7]. More important is where it would live: SQLite documents its locking as "known to operate incorrectly for some network filesystems", with corruption as a result, and write-ahead logging needs every process on one host because its shared-memory index cannot work across a network filesystem [4][5][6]. A journal of small files with one appender per file needs no cross-host locking. Reopen only if target environments stop including shared network mounts.

## 5. Recommended design

### 5.1 Location, files and framing

The journal is a new top-level directory of the data root, `journal`, beside `mailboxes`, `peers`, `evidence` and `locks`. Builds from 0.3.0 onward walk the data root only by known names, so none sees it; the scope index set this precedent. The prior-art data-root list (R18) needs the same amendment, and the journal code needs its own entry in `scripts/layers.config.ts` (red line 1), with the port in `ports/store.ts`. Inside it:

- `format.json`: the marker, with a major and minor number, a state (`migrating` or `ready`) and the current epoch identifier, written by temporary file and rename.
- `registry/<host>/<series>.json`: one presence record per live writer: session id, build version, host identifier, run id, and the lock-style process owner record (section 7.2).
- `<epoch>/<host>/<series>/<segment>.seg`: segment files. One journal per writer host: only processes on one host append under that host's directory, so no two hosts append to one file, and readers follow every host's journal. Within a host a series is provisionally one writer process (start time, pid and a random id in the name), so exactly one process appends to a series.

A segment is a sequence of frames: a two-byte magic, a four-byte little-endian body length, a four-byte CRC-32 of the body from `zlib.crc32` (built into `node:zlib`, added in Node 22.2.0 [15]), and the body, compact UTF-8 JSON. The first frame is a header carrying the format major and minor, epoch, host, series, segment number and the previous segment's name. There is no seal frame: a segment is never modified after rotation. Frames are self-delimiting and checksummed, so a partly written or partly copied tail is ignored until complete. Readers ignore unknown body fields, which is how a minor version adds information. The length is bounded by `journal.frameMaxBytes`; a longer claimed length is a bad frame, not a request to read that much. Magic, header layout and other wire constants carry `pelegate-protocol:` annotations (red line 6); everything tunable is a setting (section 10).

A notice names what changed and nothing more: the change kind (`created`, `state`, `record`, `processed`, `deleted`, `removed`, `reset`), the 32-hex mailbox directory name, for a record its kind directory and sequence number, a short digest of the scope id so followers can skip foreign notices unread, and the writer's wall-clock time for diagnostics only. Ordering comes from position in a file, never the clock. An unknown kind means "re-read this mailbox". A notice never carries message text or state: records remain the only transport (red line 3). Peer-inbox changes are not announced, because a peer may be an older build; each session polls its own inbox directly in every mode (section 7.2).

Size, as arithmetic: at about 100 bytes a notice, 32 working children append about 16 notices a second, about 1.6 KB/s or 140 MB a day across all series if nothing were removed. Per series the rate is small: one busy child writes about 50 bytes a second, so a 1 MiB segment lasts about six hours and rotation is rare. Growth is dominated by the count of short-lived series, so removal of dead series (section 5.5) is part of the first release. Segment size: TBD: probe 1, expected 1 MiB, since a busy series then rotates a few times a day and a cold read of one segment stays small.

### 5.2 Write ordering

A writer makes the change durable first (temporary file, fsync, rename, directory fsync) and appends the notice second. A crash between them leaves a record with no notice, found by the reconcile scan; the reverse order could announce a record that does not exist yet and cost every reader a failed read. A notice is one `write` of one whole frame to a descriptor opened with `O_APPEND`, with no fsync per notice, since the journal is advisory; the new segment's header is fsynced at rotation. The hook sits in the four store write methods and the removal methods behind the port, so it covers every writer that uses the pelegate store. Writers outside the store (scope index, evidence, Claude Code queues) stay unannounced because discovery does not use them.

### 5.3 One journal per host, and within a host one series per process

Recommended: one journal per writer host. A shared file across hosts needs atomic append across clients, and `open(2)` says `O_APPEND` may corrupt files on NFS with more than one appender because the client simulates append with a race [1]; NFS write operations carry an explicit offset and no append operation exists [2]. With one journal per host only one client ever appends to a file, so the race cannot occur on any filesystem. How a host is identified, and how a dead host's directory is removed, are open (section 12); the recommendation does not depend on either.

Provisional within a host: one series per process, not a shared host file. Appending to one file under local `O_APPEND` is probably safe, but "probably" on a client that may itself be a network client is what probes 2 and 3 test. A series has one appender, so it needs no atomicity assumption and no lock; a lock adds a stale-lock risk because holders die and NFS lock recovery depends on protocol version [8][13]. The cost moves to the reader: an idle pass touches one file per live series, linear in live sessions (tens), not in mailboxes or records.

What overturns it: probe 1 at 1 ms delay with 32 series. If the idle pass costs more than TBD: probe 1, expected about a tenth of the walk, since a few calls per series against a walk of hundreds to thousands is already an order of magnitude cheaper, processes on a host should share a host file under a lock, which also needs probe 3 to show zero loss at under about three times plain append cost. Conversely, if probe 2 shows the emulated non-atomic append loses under about one percent at paced rates, a shared host file with the reconcile scan covering loss is acceptable on loss grounds and the choice comes down to probe 1. Probe 2 also checks that a short or retried write yields only valid frames and that resynchronisation from magic-plus-one recovers every accepted frame; if any yielded frame fails its expected body, the checksum gets a longer check.

### 5.4 Reader cursor and resynchronisation

A reader keeps per series a cursor of (host, epoch, series, segment, byte offset), in memory only: a restarted session scans first anyway (section 7.1). On every pass it lists each known host's directory (one `readdir`, bounded by the live and not-yet-removed series count) rather than relying on a directory mtime, which a network client may cache for 30 to 60 s [3] and which would delay the first notices from every new child; new hosts are found at the reconcile scan. A series first seen is read from byte 0 of its lowest segment, not from a "recorded end": it was created after the bootstrap scan, so everything in it is news. Then, per known series, the reader opens the current segment (reopening each poll, since client attribute caching can hide new bytes on a long-held descriptor for up to `acregmax` (60 s) while `open` revalidates [3]) and reads from the offset to the end. The reopen rule changes to a held descriptor only if probe 1 shows reopening costs more than about three times a held `fstat` at 1 ms. Cost of an idle pass: TBD: probe 1, expected one readdir per host plus two to three calls per live series, since a pass is a reopen and an `fstat` and reads nothing.

A frame failing its length or checksum at the tail is a write in progress or a partial copy: the reader stops and reopens next poll, and after `journal.tailReopenAttempts` the same bad frame is a gap. A bad frame mid-file is resynchronised by scanning forward from the byte after the failed frame's magic (not its claimed length) for the next magic whose length and checksum validate; skipped bytes are a gap. A gap, an offset beyond a segment's end, an epoch mismatch or a missing segment (ENOENT, ESTALE) all mean the same: discard the cursor, run the reconcile scan, resume from the recorded ends (section 7.1). The epoch check is required: probe 4 lost 4 of 12 notices silently with it off and none with it on.

Replay is idempotent. A notice is a hint to re-read a mailbox, so applying one twice, late or out of order repeats a read of files that are the source of truth, and delivery is already at-least-once with a processed-id set. A notice is identified by (host, series, segment, offset), so a re-copied segment can also skip positions already applied. Consumers take a changed-set instead of re-walking: the status tracker reloads only the mailboxes named, the owner watcher syncs only those, and a child reads only the record the notice names, which makes #175's cursor unnecessary in journal mode. `fs.watch` on the journal directory stays a same-host fast path that only schedules an early poll, since inotify does not report remote changes [8]; the timer is the guarantee.

### 5.5 Rotation, compaction and removal

A writer rotates its own series, so no rotation owner exists to elect. Steps: write a temporary header file for the next segment (R1), publish it under the next name with an exclusive link or rename (R2; `EEXIST` means another process already did), remove the temporary name (R3). The design drops the seal that probe 4 also tried (a final frame appended to the old segment): a reader that steps to the next segment whenever it exists lost nothing at any crash point without it, and omitting it means a segment's bytes never change after rotation. A crash at R1 leaves a temporary file that segment listing ignores and the dead-series removal below sweeps; ENOSPC at R1 or R2 leaves the writer on its current segment, with one raised issue, and notices keep appending until the disk allows rotation.

Rotation-safe reader order: at the end of segment N the reader (1) checks whether segment N+1 exists, (2) if it does, drains N to its end again on a fresh open, (3) then switches to N+1. The writer appends its last notice to N before publishing N+1, so once N+1 is visible every byte of N is already written; a reader that checked for N+1 after its last drain and then switched would skip a notice appended in between (the 2-of-5 miss the straggler case in probe 4 shows). An interleaving test (append, rotate and read at every ordering) is required in step 2.

Compaction is one unlink of the oldest whole segments beyond `journal.retainedSegments`. Rotation and compaction only add segment files and retire whole old ones; they never rewrite bytes a copy elsewhere may hold. A crash leaves either file set, both readable; a reader whose offset sits in a deleted segment gets ENOENT and a gap (probe 4: 1 gap, 0 silent loss). A writer removes only its own series' old segments.

Dead-series removal is done only by the host that owns the series, by the retention sweep under its sweep lease. Liveness here is per host: pid and boot-id checks prove a process dead only on the machine where it ran, and are even weaker across PID namespaces (#40), so a series, lock or migration owner recorded for another host is never declared dead from this host. The sweep removes a series only when its host identifier is this host's, its owner process is proven dead, and its newest segment is older than `journal.segmentRetentionMs`; it takes the series' lock, re-checks the owner identity and run id under that lock, and then unlinks. What stays racy: a live writer in a different PID namespace on the same host can still look dead, and its segments can be unlinked while it appends; the damage is bounded to reconcile latency, because notices are advisory and the reader sees a gap. When a holder cannot be proven dead the action waits and raises one notice asking the owner to look; nothing is killed or stolen (red line 5). Retention must exceed the reconcile interval so a reader that lagged by one interval still finds its segment.

### 5.6 The reconciliation scan and its staleness bound

The reconcile scan is today's full walk, with one change: it lists the root with force, bypassing the root-listing cache (`mailbox.rootRelistMaxMs`), because today's poll walk reads a cached listing for up to that long and an older build's new mailbox would otherwise wait the cache plus the interval. In journal mode it runs at `journal.reconcileMs`, at session start, and right after any gap. In mixed mode (section 7.2) it runs at today's cadence and treats notices as hints, so the bound is today's: `mailbox.rootRelistMaxMs` plus a poll. The promise is "no loss, bounded delay". In journal mode the bound for an older build's change, or a lost notice, is `journal.reconcileMs` plus, on a network mount, the client's directory-attribute window (30 to 60 s by default [3]), which today's poll has too. Default: TBD: baseline question 3, expected 30 to 60 s, since `health.staleScanMs` and `mailbox.rootRelistMaxMs` already accept bounds of that order. The scan must be cheap enough to run that often: TBD: baseline question 2, expected tens of milliseconds locally for a few hundred mailboxes, since it is one listing and one stat per mailbox; if not, the default grows and step 1 matters more.

## 6. Incremental ladder

Each step is useful and shippable alone; step 1 needs no journal. Every step that changes a read path carries a timing comparison with the parent commit on Node 22.19.0 and 24 (AGENTS.md, store reads), with repeats so the spread is known.

**Step 1: cheaper polls and reloads.** Back the fallback poll off again after a transient watch error (#183); give the child pass a cursor so it reads only owner-to-child records above the last handled (#175); carry changed mailbox names from the watch signature into the status reload (#211). Buys less redundant reading with no new format. Costs a little cached state per consumer; the reload still needs the signature walk to learn which mailbox changed. Done check: per change, a test that fails on the parent (a poll stuck at base after one error; a pass that lists hundreds of retained steers; a reload that parses every `state.json` for one change), plus the timing. Closes #183 and #175 (after a confirming measurement, since #175 is suspected); reshapes #211. Timing: TBD: step 1 on Node 22.19.0 and 24, expected at least as fast as the parent with fewer reads per reload, since the changes only remove reads.

**Step 2: the journal in shadow mode.** Add the port, the format library (framing, rotation, cursor, resynchronisation), the writer hook, the registry and the migration (section 7). Readers tail the journal and compare the changed-set it predicts with the walk's, counting disagreements; no consumer acts on a notice. Buys the evidence this document lacks on real trees, with no behaviour change, and puts the format into every build before any build depends on it. Costs one append per store write on a hot path and new on-disk files. Done check: crash-at-each-step tests with real child processes for append, rotate, compact, migrate and epoch bump (section 8); the rotation interleaving test; a cross-version test where an older build writes during shadow mode and the counter flags it; a test that a series created after bootstrap is read from byte 0; writer-side timing. Closes none. Timing: TBD: step 2 store write path on Node 22.19.0 and 24, expected under a few percent on `append` and `writeState`, since a notice is one small unsynced write after the fsyncs a store write already does.

**Step 3: owner discovery on the journal.** `OwnerWatcher` and `StatusTracker` run on the changed-set in journal mode, with the reconcile scan at `journal.reconcileMs` and mixed-mode fallback (section 7.2). Buys the steady-state cost this issue is about: an idle poll becomes one readdir per host plus a few calls per live series. Costs the staleness bound of section 5.6 for older-build writes and lost notices. Done check: a fault test that drops notices (found within the bound), an unannounced-writer test (mixed mode entered, and left only after the quiet window), a flapping test, and idle and busy tick timings against the parent and step 2. Completes #211. Timing: TBD: step 3 idle poll tick on Node 22.19.0 and 24 at 0, 0.2 and 1 ms delay, expected an order of magnitude fewer metadata calls than the parent on hundreds of mailboxes, since each live series costs a few calls against a stat per retained record.

**Step 4: remaining readers and removal.** The child pass reads only the records a notice names; the retention sweep removes dead series and old segments per section 5.5. Done check: a sweep test that refuses an unverifiable or other-host owner and removes a proven-dead same-host one, and a gap test for a removed segment. Timing: TBD: step 4 child pass with 500 retained steers, expected flat in retained steers, since the notice names the record. The peer inbox stays on direct polling; #194 stays independent.

**Step 5: conditional.** Add the scope-digest check so followers skip foreign notices unread, and re-evaluate cold start against #206's trigger, only if the cold cell of baseline question 2 still scales with foreign mailboxes after step 3.

### 6.1 Crossing hosts (future rung)

A direction, not a commitment; nothing above depends on it. Because the journal is only files, a copy of one host's journal on another host is as good as the original, so a first cross-host mode could copy each host's journal directory to the others with an ordinary file-copy tool. The design already supports this: one appender per file, self-delimiting checksummed frames (a partly copied tail is ignored), idempotent replay keyed by host, series, segment and offset, and rotation that only adds files and retires whole old ones. What it would still need: the mailbox records themselves (a notice says where to look, and a remote reader has nothing to read until the records exist on its host), per-host `hc` liveness (a journal or registry entry from another host is presence for the journal only, red line 4), and cleanup that acts only on its own host's agents under their run ids (red line 5).

## 7. Migration plan

A reconcile scan is today's full walk. Journal mode: a session trusts notices and reconciles at a long interval. Mixed mode: it reconciles at today's cadence and treats notices as hints.

### 7.1 Bootstrapping

A session with no cursor first records the current end of every series, then runs a full scan, then tails from the recorded ends. Anything written during the scan is replayed from the journal; a duplicate is harmless because delivery is at-least-once with a processed-id set. Gap handling and the from-byte-0 rule for series created after the bootstrap are in section 5.4; an unknown change kind means "re-read this mailbox".

### 7.2 Mixed-version trees

Older builds cannot announce themselves, so a newer build infers them from three signals.

**Presence registry.** Every journal-capable session keeps a registry record (section 5.1). Absence means "old, or not running", never "safe".

**Unannounced change.** A scan-observed change to a mailbox (its `state.json` signature or its set of record names differs from the previous scan's) with no notice naming that mailbox in the journal after `journal.noticeGraceMs` has passed since the scan saw it. The grace is longer than the gap between a record's rename and its notice (a writer appends the notice second by design, section 5.2), so an in-flight write is not a false positive. A scan that follows a gap or an unreadable tail does not count, since a lost notice and an older writer look the same and the scan covers both. One unannounced change moves the session to mixed mode.

**Foreign lock owners.** A lock whose owner process is on this host and not in the registry shows a live non-journaling holder. Owners on other hosts or in other PID namespaces cannot be judged (#40), so this signal can raise suspicion, never clear it.

**Leaving mixed mode** needs a quiet window of `journal.quietWindowMs`, a duration at least as long as the retention sweep interval (`mailbox.gcIntervalMs`, 1 h) and the peer-inbox cleanup, with no unannounced change and no unexplained lock owner. It is evidence, not proof: a remote older build cannot be proven dead, so if one starts afterwards its first write is unannounced and the next reconcile scan catches it, within the bound of section 5.6. A setting (`scan`, `shadow`, `journal`, `auto`) lets an operator override the inference. Window: TBD: baseline question 3, expected `mailbox.gcIntervalMs`, since one full sweep interval is the shortest span in which every older-build writer type has acted at least once. A flapping test (mode changes per hour under steady older-build traffic) is required.

Two cross-session writers are riskiest. A peer message is appended by another session, possibly older, straight into this session's inbox with no version check, so each session polls its own peer inbox directly in every mode and takes nothing about it from the journal. An older build's retention sweep retires and deletes other scopes' mailboxes with no notice; a follower treats a notice for a vanished mailbox as a no-op and relies on the reconcile scan to find removals. Newer builds' sweeps are announced through the same store methods.

### 7.3 Versioning (#101)

The journal reuses no stored-record shape, so today's rejection of a different `version` value never applies to it. Each header and the marker carry a major and a minor. Frames are length-prefixed, so minor additions are tolerated by skipping unknown trailing bytes and unknown kinds. A newer major is held, not quarantined: the build never renames, truncates, compacts or writes it, stays in mixed mode, and raises one issue naming the cause (journal major N, this build reads M) and the action (upgrade this session).

### 7.4 Rollback and re-upgrade

An older build sees nothing new, and its writes become unannounced. What stays is the journal directory, marker, stale registry and segments that stop growing. On re-upgrade, the first newer-build process that finds no fresh registry entry starts a new epoch, because nobody was announcing in the interval; every cursor from the old epoch is then a gap. "Fresh" is judged by record age (`journal.registryStaleMs`), never by pid, since a registry entry from another host cannot be checked for liveness. A session that stayed running through the rollback never sees an epoch change; unannounced-change detection covers it. Writers compare the marker's epoch at each registry refresh and each rotation and, on a change, close their series and open a new one in the new epoch, so a writer never keeps appending to an epoch nobody reads. The invariant: no session trusts a journal span it did not witness from a full scan.

### 7.5 Coupling to scope-local directories (#206)

Keep them independent, journal first. The journal is additive and rolls back to a no-op; a layout change orphans visibility for an older build and forces dual writing. The scope digest in each notice removes most of #206's trigger without a layout change, and the mailbox name in a notice stays the directory name, so a later regrouping needs only a resolver.

### 7.6 Migration mechanics

The migration initialises the journal once, under a lock in the locks area claimed with the existing fair, non-waiting primitive. Today's owner record has a claim UUID and no run id, so for this lock name it gains an optional run id and host identifier (only builds opening this name read them). Displacement is same-host only: a holder recorded for another host, or one that cannot be verified, is never displaced. The session then stays in scan mode and raises one issue naming the cause (migration lock held by host H, run R) and the action (ask the owner to finish or remove it). Every step is idempotent, so two concurrent migrators converge, and each step re-reads the marker and lock owner and stops if either no longer names its run; the lock check is a guard, not a proof, since between check and action another process can still act.

Steps: (1) claim the lock. (2) Read the marker; if ready at the current major, release and exit. (3) Write the marker as `migrating` with run id and a new epoch. (4) Create the epoch directory; writers create their own series lazily. (5) Rewrite the marker as `ready`, the single commit point. (6) Release the lock. Sessions without a ready marker stay in scan mode. The epoch bump of section 7.4 is steps 1 and 2, then creation of the empty epoch directory, then one marker rewrite to `ready` with the new epoch (the commit point), then release; the marker never passes through `migrating` during a bump, so other sessions are not pushed to scan mode.

Crash states, migration then bump. Before 1 or at 1 to 2: nothing written; the next session proceeds. After 3: marker `migrating` with a dead run; a claimant that proves the holder dead on this host deletes only artifacts of that epoch and restarts at step 3 with a fresh epoch. After 4: the same, plus an empty epoch directory removed by that rule. After 5 before 6: journal ready, stale lock; the next session proves the owner dead, retires the generation, finds ready. Bump crash before its commit: a stray empty epoch directory the sweep removes; after commit before release: a stale lock, handled as above. Nothing outside the journal directory is deleted. Crash-at-each-step tests with real child processes are required.

## 8. Failure sequences

Crash tests with real child processes, one per step, are required (prior-art idea 8). State after a crash, and what the next reader or the reconcile scan does:

**Append.** (1) Temporary record written: invisible, swept later. (2) Renamed or (3) directory fsync pending, no notice yet: the record exists unannounced and the reconcile scan finds it within the bound of section 5.6; nothing is lost. (4) Notice half written: the series' tail holds a torn frame; a reader reopens, then after `journal.tailReopenAttempts` declares a gap, rescans and resynchronises. The crashed process's series never grows again (a restart opens a new series), so the torn frame costs only itself. If the notice write fails without a crash (disk full, I/O error), the store write still succeeds and the writer raises one issue: "journal notice write failed (cause); sessions fall back to the reconcile scan within journal.reconcileMs; free space under the data root or set journal.mode to scan". Probe 2 pending: TBD: probe 2 short-write case, expected every accepted frame recovered after magic-plus-one resynchronisation, since an abandoned frame costs only itself.

**Rotation.** Probe 4 stopped a rotating writer after each of its steps; with the step-to-next reader nothing was lost at any point (a reader that waits for a seal loses the next segment's five records when the writer dies after R2, which is why there is no seal). The straggler row (an append to the old segment after the reader left, 2 of 5 missed, unflagged) is the case the drain-then-switch order of section 5.5 closes; an interleaving row is pending: TBD: probe 4 rerun with the drain-then-switch order, expected 0 missed, since the final notice is written before the next segment is visible.

**Compaction and removal.** One unlink of the oldest whole segments: a crash leaves either set, both readable. A reader with an offset in a deleted segment gets ENOENT and a gap. A crash between two unlinks of a dead series leaves a readable remainder that the next sweep finishes or leaves if the owner proves live. The race with a live writer in another PID namespace is stated in section 5.5.

**Migration, bump and reader.** Section 7.6 gives the state after a crash at each step; nothing outside the journal directory is ever touched and a crashed migration never changes behaviour. A reader crash loses only its in-memory cursor and starts with scan-then-tail. A journal replaced by a restore arrives with a new epoch and every cursor becomes a gap.

## 9. Related issues

**#211 (status reload re-reads every mailbox): reshaped.** Step 1 carries changed names from the existing signature; step 3 replaces the signature walk with notices and finishes it.

**#194 (peer drain queue cap): independent.** It is memory held by one drain, solved by a store-side `limit` on `list`. Peer inboxes are not announced, so the journal cannot shrink that listing; journal consumers should use the same `list` options.

**#206 (group mailboxes by scope): independent, journal first.** The journal removes the steady-state walk with rollback intact; the layout change removes the cold learning pass. Reopen #206 on its own terms if after step 3 the cold cell still scales with foreign mailboxes past TBD: baseline question 2, expected a few hundred foreign mailboxes, since that is the scale its trigger names.

**#175 (child pass re-lists every record): fixed first in step 1, superseded in journal mode.** A cursor is right in scan and mixed modes; a notice naming the record removes the listing altogether in journal mode.

**#183 (poll does not back off after a watch error): independent, step 1.** The poll remains the detector in scan and mixed modes and wherever watch events fail.

**#101 (tolerant reads of newer versions): reshaped, partly landed.** The tree already tolerates unknown fields on read from 0.3.0 and rejects a different `version` value. The journal reuses no stored shape and carries its own major and minor (section 7.3). Whether it ships before, with or after the remaining #101 work is open (section 12).

## 10. Proposed settings

A new `journal` section of the typed schema, each key with a bound and description; `docs/settings.md` is generated. Defaults are placeholders until the probes and baseline report.

- `journal.mode` (`scan`, `shadow`, `journal`, `auto`): TBD: step 2 shadow comparison, expected `shadow` in the first release and `auto` after step 3, since shadow collects evidence and auto enters mixed mode on evidence.
- `journal.reconcileMs`: TBD: baseline question 3, expected 30000 to 60000.
- `journal.segmentMaxBytes`: TBD: probe 1, expected 1048576.
- `journal.retainedSegments`: TBD: baseline question 3, expected 4.
- `journal.segmentRetentionMs`: TBD: baseline question 3, expected 600000, since it is several reconcile intervals and keeps dead series from piling up.
- `journal.frameMaxBytes`: TBD: probe 2, expected 4096, since a notice is about 100 bytes.
- `journal.tailReopenAttempts`: TBD: probe 1, expected 3, since one reopen can still land in an attribute-cache window.
- `journal.noticeGraceMs`: TBD: step 2 shadow comparison, expected 5000, since it must exceed the measured gap between a record's rename and its notice.
- `journal.quietWindowMs`: TBD: baseline question 3, expected 3600000, equal to `mailbox.gcIntervalMs`.
- `journal.registryRefreshMs`: TBD: probe 3, expected the value of `health.staleScanMs`.
- `journal.registryStaleMs`: TBD: probe 3, expected three times `journal.registryRefreshMs`, since one missed refresh must not look like absence.

Cross-field rules: `segmentRetentionMs` at least `reconcileMs`; `frameMaxBytes` below `segmentMaxBytes`; `noticeGraceMs` below `reconcileMs`; `quietWindowMs` at least `mailbox.gcIntervalMs`; `registryStaleMs` at least twice `registryRefreshMs`. Existing poll settings keep their meaning, and the owner snapshots journal settings into each child's bootstrap like the rest.

## 11. Decisions and falsifiers

Each consequential decision with the result that would overturn it; cheap-to-reverse choices are not listed.

- **Advisory journal, records stay truth.** Overturned if the reconcile scan at `journal.reconcileMs` costs more calls per second than TBD: baseline question 2, expected 5 percent of today's poll at its base interval, since the backstop must be much cheaper per unit time than the poll it replaces.
- **One journal per writer host.** Overturned if probe 2 on a real network mount shows atomic append across clients.
- **One series per process within a host (provisional).** Overturned by probe 1 or probes 2 and 3 as in section 5.3.
- **Record first, notice second.** Overturned by any crash state where a notice names a record a reader cannot read and cannot recover from.
- **No seal; drain-then-switch reader.** Overturned by any crash or interleaving point where that reader loses a record.
- **Each writer rotates its own series; the owning host retires dead series.** Overturned by dead series accumulating faster than TBD: probe 3, expected one per process start, since short-lived processes create a series on first write.
- **Epoch check on every segment.** Probe 4 already shows silent loss without it.
- **Mixed mode on evidence, left after a quiet window.** Overturned by an older-build write undiscovered past the bound of section 5.6, or by flapping beyond what the window predicts.
- **Own peer inbox always polled directly.** Overturned if its poll cost exceeds TBD: baseline question 6, expected a few percent of the journal's gain, since it is one directory listing.
- **Journal first, layout later.** Overturned if after step 3 cold start or poll cost still scales with foreign mailboxes past the threshold in section 9.
- **A newer major is held, not quarantined.** Overturned by a compatibility test showing older-minor logic can read it safely.
- **Epoch bump when no fresh registry entry exists.** Overturned by a rollback and re-upgrade test in which a session trusts a span it did not witness and misses a change.
- **Optional run id and host on the migration lock's owner record.** Overturned by an older build misreading a record on that lock name.
- **SQLite and markers rejected.** Overturned by probe 5 showing a marker stat flat in scope count whose counter survives one-tick granularity, or by target environments with no shared network mounts.

## 12. Open questions for the maintainer

1. **May lock owner records gain an optional run id and host identifier?** The migration lock needs it: today's record has a random claim id and no run id, and red line 5 asks cleanup to carry one. Recommendation: yes, optional, written only for the new lock name so older builds never read it. The alternative, a marker carrying the run id with a lock that does not, cannot tie the lock owner to a run.
2. **Does the journal ship before or with the remaining tolerant-version reads (#101)?** It does not depend on them. Recommendation: before, since the format must be in every build before any build trusts it; together would couple two reviews.
3. **Does #206 stay decoupled?** Recommendation: yes, journal first; reopen if step 3 leaves the cold cell scaling with foreign mailboxes.
4. **Is shadow mode on by default in the first release?** Recommendation: yes; it is the only way to collect disagreement evidence on real trees, at one small append per store write, measured in step 2.
5. **How is a host identified?** Options: a hash of the hostname; a random identifier persisted in a per-host file outside the shared data root; the boot identifier the lock code reads on Linux. A random identifier is recommended because hostnames collide or change, but ephemeral hosts (containers) then create a new directory per start. This must be settled before the first journal release, because it names the directory, and the recommended layout is provisional until it is.
6. **How is a dead host's journal removed?** Only the owning host's sweep acts on a directory, so a vanished host's directory would stay and be listed forever. Options: an operator command naming the host, run only after the operator confirms the host is gone; or a sweep that acts only on proof from a run-id-checked record. Recommendation: the operator command, since proof across hosts does not exist (#40).
7. **Is the cross-host direction (section 6.1) worth planning around?** Recommendation: leave it unbuilt but keep the three properties it needs (one appender per file, idempotent replay, no in-place rewrite), which cost nothing now.

## 13. Sources

1. open(2), Linux manual: `O_APPEND` on NFS. https://man7.org/linux/man-pages/man2/open.2.html
2. RFC 1813, NFS version 3: WRITE takes an explicit offset. https://www.rfc-editor.org/rfc/rfc1813.html
3. nfs(5), Linux manual: attribute cache defaults, close-to-open consistency. https://man7.org/linux/man-pages/man5/nfs.5.html
4. SQLite, "SQLite over a network, caveats and considerations". https://www.sqlite.org/useovernet.html
5. SQLite, "Write-Ahead Logging". https://www.sqlite.org/wal.html
6. SQLite, "File locking and concurrency" and "How to corrupt an SQLite database file". https://www.sqlite.org/lockingv3.html and https://www.sqlite.org/howtocorrupt.html
7. Node.js, `node:sqlite` documentation. https://nodejs.org/api/sqlite.html
8. inotify(7), Linux manual: remote changes on network filesystems are not reported. https://man7.org/linux/man-pages/man7/inotify.7.html
9. rename(2), Linux manual: atomic replace, with the NFS retransmit caveat. https://man7.org/linux/man-pages/man2/rename.2.html
10. Maildir, Courier documentation. https://www.courier-mta.org/maildir.html
11. git reftable documentation. https://git-scm.com/docs/reftable
12. Watchman clock specifications. https://meta.github.io/watchman/docs/clockspec
13. RFC 7530, NFS version 4, section 1.4.6 (caching, locking). https://www.rfc-editor.org/rfc/rfc7530.html#section-1.4.6
14. flock(2), Linux manual: emulation on NFS. https://man7.org/linux/man-pages/man2/flock.2.html
15. Node.js, `zlib.crc32`. https://nodejs.org/api/zlib.html
16. Probe 4 and the discovery baseline: scripts under `scripts/bench/journal/` and the bench scenarios, committed with the bench scripts; measurements come from one local machine on Node 24 only, and pending probes and cells are placeholders above.

Statements marked as background knowledge (Kafka's segment and checksum design, SMB append semantics, the fresh-instance signal in watchman) were not confirmed from a fetched primary source; this design does not rely on them.
