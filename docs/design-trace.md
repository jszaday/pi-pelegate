# Design: a trace window on disk

Status: built for #482. Section 2 lists what is still open; how to use it is in [`docs/usage.md`](usage.md#recording-a-trace). Terms: a **span** is the record of one operation (a service call, a call to hc, a hook) with its start and duration; a **run** is one launch of an agent, named by its random run id; the **window** is the last spans of every process, in small files; a **kept window** is a set of those files saved from deletion.

## 1. Purpose and scope

A launch sometimes takes 25 s instead of 2 s and leaves nothing to look at. Version 1 records in batches, rotates files, keeps a window on request, and writes a file that Perfetto opens. That has to be enough to name the slow call and the calls that waited behind it. Recording is off by default, never fails or delays the operation that it records, adds no dependency, sends nothing anywhere, and writes files that only the user can read.

Later (#495), and not designed here: keeping the window automatically after a slow call, a report of where the time of one request went, spans for the steps of a launch, and spans for the Claude Code hooks and their queues. Version 1 leaves room for them: any process can keep a window without the help of the others (section 3), spans have fields for run, request, record and terminal ids and for the moment when a request was sent (section 4), the head has a role for hooks, and a new field needs no new version.

## 2. Unknowns, ranked by how much they could change this design

| #   | Unknown                                                                                                                                                                | State                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Does a window kept by hard links hold every span that was written, or still in a writer's memory, while writers rotate, stand still or are killed and a sweep deletes? | retired on macOS with a local disk (section 10): only files at the old end of a process are lost, and the unwritten batch of a killed process. Linux and network file systems are not measured.                                                                                                                                                                                             |
| 2   | Does hc answer the requests of one connection in order? If not, a call "behind" a slow one did not wait for it.                                                        | retired for macOS and hc 0.1.23: in 256 repetitions behind slow calls of 1.3 to 29 s none was answered out of order, a second connection was not held up, and a call that had been given up still held up those behind it. Linux, hc's framed mode and remote terminals are not measured. The files hold only facts, so another order would change the converter's rule and not the format. |
| 3   | Does Perfetto draw arrows between asynchronous spans in its JSON format? The support was found in its source, not in its documentation.                                | open: a person has to open the example once. If not, the converter writes the protobuf format.                                                                                                                                                                                                                                                                                              |
| 4   | What does recording cost a short hook?                                                                                                                                 | open, and only needed before hooks record: about 8 ms more on 240 ms, below the noise of a busy machine.                                                                                                                                                                                                                                                                                    |
| 5   | How long does a synchronous write block?                                                                                                                               | retired: 5 ms at p99 for 100 spans, at a load of 14 to 29 on 10 cores. Writing is asynchronous.                                                                                                                                                                                                                                                                                             |
| 6   | Do periodic operations push the interesting ones out?                                                                                                                  | retired: an idle owner writes about 0.3 KB a minute, a launch 1.4 to 1.9 KB in owner and child together (fake hc, simulated time). One rule for all.                                                                                                                                                                                                                                        |
| 7   | Is the monotonic clock comparable between processes?                                                                                                                   | retired for macOS: 4000 of 4000 readings in order. Linux is not measured.                                                                                                                                                                                                                                                                                                                   |

## 3. Files, and how a window is kept

All processes that share a data root write into one directory, `<data root>/trace/live`. A file has one writer and is named by process start, pid, a random part, and a number that counts up. The directory is flat: one listing then shows the files of every process, and a short-lived hook leaves no directory behind. Several processes never share a file, because whole appends are not guaranteed on every file system.

**Writing.** A recorder creates its file with a head when it starts, so that even a process that stands still soon afterwards can be found. A flush then does the following, one at a time:

1. It appends the batch to the open file.
2. It checks that the path still leads to the open file. If not, a sweep has deleted the name: it starts a new file and writes the batch there as well. The reader removes the repetition by process and span id.
3. If the file is full, it starts the next one and deletes its oldest beyond `trace.filesPerProcess`.

Appending comes first in both cases, because a batch that waits in memory while a window is kept then still reaches the file that was linked.

**Keeping.** The process that keeps a window needs nobody's help:

1. It creates a temporary directory under `<data root>/trace/kept`, lists the live directory and makes a hard link to each file, oldest first, because those are deleted first. It lists again until nothing new appears, for a bounded number of times.
2. It waits for a little more than one flush interval and links once more, for processes that have started in the meantime.
3. It writes a manifest (time; for each process the files kept, the files that were listed but had vanished before the link, and gaps in the numbers) and renames the directory to its final name, which has a random part.

| Case                                                     | What happens                                                                                                                                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A writer rotates, or the sweep deletes, during the links | The oldest files of a process can vanish between listing and link, which shortens its window at the old end. The manifest reports them. A file deleted before the first listing is outside the window. |
| Spans in another process's memory                        | Its next flush goes to the linked file. A process killed before that loses its batch, with or without a kept window.                                                                                   |
| A process that is blocked or stopped                     | Its files are linked without it. When it goes on, its batch arrives in the linked file, also if the live name is gone.                                                                                 |
| The current file goes on growing                         | Until its writer rotates, so by less than one file for each process. The converter accepts a file that grows.                                                                                          |
| The process that keeps is killed                         | A temporary directory remains, and the sweep deletes it after `trace.maxAgeMs`.                                                                                                                        |
| No hard links on the file system                         | `keep` refuses and names the cause. `export` of the live window still works.                                                                                                                           |
| An agent on another machine with the same data root      | Covered. Its last batch may arrive later, as its file system allows.                                                                                                                                   |
| An agent with another data root (#382)                   | Not covered. The converter names each launched terminal that has no file.                                                                                                                              |

**The alternative, a marker file** that says "delete nothing", also covers killed and blocked processes. But every writer and the sweep have to obey it, all windows keep growing for as long as it stands, and a link still has to follow. Reopen if a kept window lacks a span that was neither in the oldest files of its process nor in the memory of a killed one, and the manifest does not say so.

**Limits.** `trace.totalMaxBytes` is a target and not a cap: the sweep deletes the oldest files beyond it, but spares the newest file of each process until `trace.maxAgeMs`. Older files are always deleted. The sweep need not know that a window is being kept: what it deletes before the first listing is outside the window, what it deletes afterwards is reported, and the spared file is the one that a stopped process still writes to. It runs with the hourly retention, also when recording is off, and when a long-lived recorder starts a file and the last sweep is older than `trace.sweepMs`. It needs no proof that a writer is dead, because trace data is expendable. Between two sweeps the live files can grow to the limit of one process times the number of processes. At most `trace.keptMax` windows are kept. At this limit, keeping is refused with a pointer to `trace clear`; it never deletes a window that somebody asked for.

**Failure.** One flush runs at a time. A failed write drops the batch, counts it, and the next attempt follows after `trace.retryMs`. After a short write the next batch starts with a line break, so that only the torn line is lost. While a file cannot be rotated, recording stops at the size limit and tries again after the same time. The number of lost spans goes into the clock line of the next batch that succeeds, and into each head. While a write is slow or the recorder waits, spans beyond `trace.bufferMax` are dropped and counted. Nothing is thrown. `trace status` and the notices of an export show the losses. Each process also logs one warning with a code and no path, except where the error output can reach a model; in a pi session the default logger drops it, as it drops every warning.

At exit, the same steps run synchronously for all that is in memory, including a batch whose write has not been confirmed. This write starts with a line break, in case an unfinished one left a torn line, and a new file takes the next free number.

## 4. The span

The earlier `TraceEvent` could not serve: it had no id, so overlapping calls of the same kind could not be paired; its only time was the wall clock; and it carried error messages. The new types and the sink go into a `trace` module of their own in `ports`, since the hc client may import only ports and settings, and since two interfaces named `TraceSink` in one file would merge. The table of operations, the encoder and the reader are a new module in `kinds`, checked against the types with `satisfies` and free of typebox, which the hooks must not load.

```ts
interface TraceSink {
  start(op: TraceOp, facts?: TraceFacts): TraceSpan; // gives the id, reads the monotonic clock
}
interface TraceSpan {
  add(facts: TraceFacts): void; // ids that become known later
  sent(connection: number): void; // hc only: the request was written to this connection
  answered(): void; // hc only: an answer came, as an error or after the call had been given up
  end(outcome: "ok" | "error" | "aborted", code?: string): void;
}
interface TraceFacts {
  run?: string;
  request?: string;
  record?: string;
  terminal?: string;
}
```

`traced` keeps the parameters that its callers use, so they stay as they are (`fields`, which none used, is gone): source and operation together form the key of the table, and a label is no longer passed on. New is that `fn` gets the span, so that a launch can add its run id, which is made inside the traced function; no service does so yet. The hc client adds the terminal id itself. None of these methods throws. A call copies the listed values and nothing else, and encoding waits for the flush: encoding would add about 300 ns to the operation. Start, sending and end together cost it about 0.3 µs, and a call to hc against a stub took 11.3 µs instead of 9.6 with recording on and the same as before with it off (medians on a busy machine).

| Field on disk          | Content                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `op`             | number within the process, never used twice; a key of the closed table, such as `hc.terminal.read`                                                        |
| `t`, `d`               | start and duration in whole microseconds of the monotonic clock                                                                                           |
| `out`, `code`          | the outcome; a code from the closed unions that exist (service, hc, mailbox), a listed errno, or `other`                                                  |
| `run`, `req`, `rec`    | lowercase UUIDs, where known                                                                                                                              |
| `term`                 | `t` and digits; the address of another machine becomes `remote`, because it contains the machine's name                                                   |
| `conn`, `sent`, `late` | hc only: number of the connection, time from the start to sending, time from the start to an answer that was an error or came after the call was given up |

The encoder checks every field by these rules and drops what does not fit. A thrown error is reduced to its code, so its message, which can quote a path or a mailbox file, never reaches the recorder. **The reader applies the same rules** to every line and to the manifest, and drops unknown fields; converter and status see only its output. It reads regular files up to a size limit and skips a line that it cannot parse.

**Waiting behind another call.** The hc client sends the requests of a process over one connection, except those that hc can hold for long, a read with history and an interrupt, which each have a connection of their own (`design.md` §4.2), and hc answers a connection in order, so a slow request can hold up those behind it. A wait inside hc across connections, such as that of an interrupt of the terminal whose history is being read, shows as the interrupt's own time and not as "behind" the read. The duration alone hides that, and also contains the time to connect. The files hold only facts, and the converter works out the wait. A call has waited from its sending to the last answer that an earlier request on the same connection got before this call got its own. A request counts as answered if it ended well or has `late`. The hc client calls `answered()` for each error that came as an answer, and for an answer that came after the call had been given up, because the code alone does not tell: `protocol`, for example, stands for a bad answer and for a broken connection alike. An error without `late` means that the call was given up. A call without an answer has waited to its end if an earlier request had no answer in all that time; one that a later request has overtaken does not count. Several requests can share the blame, so each gets its own time: from its sending, or from the end of its own wait if it waited, to its answer. The converter names the request whose own time takes up most of the wait, and the first of them if two are equal. A quick call just before a slow one is therefore not blamed for it. The whole wait is drawn as "behind" that call, the rest as the call's own time. A call that overtakes a slow one has therefore waited for nothing, and a call that was given up while an earlier one was open has waited all the time. For the suspected cause of the slow launch, a `terminal.read` of 25 s on the connection that the other calls used (before #486), this gives:

```text
hc.terminal.read  25.0 s
hc.terminal.get   24.1 s   behind hc.terminal.read 24.1 s
```

**Lines.** A file holds JSON lines:

- **Head**, first in every file: format version, role (owner, child, hook, command), a random process id, pid, process start, own run, depth and terminal if it is an agent, a hash of the host id, a hash of the boot id where the system has one, the operations still open, and the number of spans lost so far. No label, session id or directory.
- **Span**, when an operation has ended. If a request that was given up is answered later, its line is written again with `late`.
- **Open**, for an operation that has not ended by a flush: once for each file, and again when a request has been sent. It has the fields of a span as far as they are known, and so do the open operations in the head. For one id the reader prefers a line with `late`, then a span, then the last open line. A killed process so leaves the operation that it was in, and a short operation costs one line and not two.
- **Clock**, with each batch after a late tick of the timer, and with each flush while a request to hc has no answer, so that a window kept or exported during a slow call shows how long it has lasted: monotonic and wall time, how late the tick was, and the number of spans lost so far.

A flush follows after `trace.flushMs`, when the batch is full, and on the next turn after an error. The timer runs while lines wait or an operation is open, so a late flush shows an owner whose event loop stood still and not a slow hc. A tick writes only if lines wait, it came late, or a request to hc has no answer; such a request ends with its timeout, so neither it nor a hook that waits for 50 minutes fills a file. The timer never keeps a process alive.

**Why not the journal's writer.** `SeriesWriter` rotates before it writes, has no place for a head with the open operations, forces its files to disk, writes synchronously, sets no private modes, throws on errors, and grows without limit when rotation fails. Reopen if a second user of a plain rotating file appears.

## 5. Privacy

- **Directories and files.** Before the first use in a process, `trace`, `live` and `kept` must be real directories of the same user with mode 0700. A looser mode is corrected; if that fails, nothing is recorded. New files are created exclusively with mode 0600. Keeping, sweeping and reading touch only regular files of the same user whose name has the exact form, and never follow a symbolic link.
- **Who switches it on.** `trace.*` cannot be set by a project. In a child, only the owner's settings in the bootstrap record count. The composition root reads that section before it creates the recorder, so the first calls are recorded; a record that is missing, invalid or of another run means off. The switch is thus inherited down the tree and never widened.
- **Sharing.** An exported file is made to be shared. It renumbers processes, hosts, runs, requests, records and terminals, and leaves out pids and wall-clock times. It still shows how many agents ran and when they worked, relative to each other, and the command says so. A kept window is not made to be shared.
- **Life span.** Live files expire, also after recording is switched off. Kept windows and exports stay until the user deletes them. Agents that already run go on recording until they end. All owners of one data root run as the same user, and each can keep the window of all.

## 6. Processes and clocks

The run id is random, exists before the child starts, and is in the child's environment from its first instruction. The head of the child carries it. The launch code of the owner is not touched in version 1, so its spans carry the terminal id instead: the hc client knows it after `terminal.run`, and the head of the child has the terminal that it runs in. The converter gives each process its own track and draws an arrow from `terminal.run` to the start of the child in that terminal. Terminal ids begin again with a new hc core, so it takes the last `terminal.run` of that terminal in the same boot before the child's start, and each launch leads to one child at most. If a later launch before that start never got an answer, its terminal is not known and could be this one, so no arrow is drawn and a notice says why. If the child runs on another machine (`remote`), there is no arrow. Child spans are not nested under the launch: a child outlives it, and on a shared track Perfetto cuts the child at the end of the parent.

An **inherited trace scope** (a trace id for the tree and the id of the parent operation) is left for later. It would keep the tree known when the files of a parent are gone; the bootstrap record can take an optional parent run for that, which older versions ignore.

Times within one boot of a machine use `process.hrtime`, the monotonic clock of the system; Node does not promise that it is comparable between processes, but it was in the test. Two files belong to one boot if host and boot id match or, on a system without a boot id, if the difference between wall and monotonic time agrees within `trace.bootToleranceMs`. All others are lined up by wall clock. The converter then says that times between them are off by as much as their wall clocks differ, and corrects nothing.

## 7. Commands and view

- `pelegate trace status`: on or off, size, time covered, processes, losses, kept windows.
- `pelegate trace keep`: keeps the window now and prints its directory.
- `pelegate trace export <file>`: writes one file for Perfetto from the live window or, with `--from`, from a kept one. It has mode 0600, and an existing file is refused. It is written under a temporary name and then hard-linked to its own, so that the whole file is there or none; without hard links it is written directly.
- `pelegate trace clear`: deletes live files, kept windows and leftovers, but not the directories. Processes that still record start new files. A `keep` that runs at the same moment fails with a message.

The format is Chrome JSON with asynchronous events and integer microseconds relative to the first span. It needs no encoder, but Perfetto calls it a legacy format. Lost spans, open operations and starts that have left the window are shown as such.

The start of the host is the gap between `hc.terminal.run` and the process start in the child's head. Some parts of a launch have no span and get none in version 1: the queue of launches in the owner, the locks, the wait for the start, the moment when the model has taken the task, and the hooks with their queues. They show only as time without a call inside `delegation.delegate`, or not at all after it has returned.

| Case                                     | What the files show                                                                                                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slow `terminal.read` during a launch     | The open or ended `delegation.delegate`, the read with its 25 s, and each call behind it. If the read was given up after its timeout, the late answer still ends the wait of the others. |
| Child killed in the middle of its launch | Its head from the start and, after one flush, the open `child-runtime.start`.                                                                                                            |
| Two processes whose clocks differ        | One boot: the monotonic clock orders them. Two hosts: a notice says so.                                                                                                                  |
| Full disk                                | Spans are dropped and counted, operations go on, the count appears once a write succeeds.                                                                                                |
| Forty agents at once                     | Forty independent writers, each about 8 ms of processor time in 20 s in the test (synchronous writes, stress rate).                                                                      |

## 8. Settings

| Setting                                       | First value     | Reason                                                              |
| --------------------------------------------- | --------------- | ------------------------------------------------------------------- |
| `trace.enabled`                               | false           |                                                                     |
| `trace.flushMs`                               | 1000            | the most that a killed process loses                                |
| `trace.batchMax`, `trace.bufferMax`           | 256, 2048 spans | bound one write, and memory while writing is slow                   |
| `trace.fileMaxBytes`, `trace.filesPerProcess` | 256 KiB, 4      | about 9000 spans at the 111 bytes of a typical call to hc           |
| `trace.totalMaxBytes`, `trace.maxAgeMs`       | 64 MiB, 24 h    | the full windows of 64 processes; longer than any hook lives        |
| `trace.sweepMs`                               | 10 min          |                                                                     |
| `trace.keptMax`                               | 5               | each at most as large as the live files at its time                 |
| `trace.keepPasses`, `trace.keepMarginMs`      | 5, 500 ms       | listings at most; the wait beyond one flush interval                |
| `trace.readMaxBytes`                          | 1 MiB           | has to exceed one file, a batch and a head; checked as a constraint |
| `trace.retryMs`                               | 1 s             |                                                                     |
| `trace.bootToleranceMs`                       | 2 s             |                                                                     |

These are choices, not measured optima.

## 9. Slices

No change to the layer table: types in `ports`, the format in `kinds`, recorder, sweep and keeping in `store`, the converter as a pure module in `core`, the command in `cli`, wired in `cli/main.ts`. Off means that a composition root passes a sink that does nothing: no recorder, timer or file exists, and a test asserts it.

| #   | Slice                                                          | Files                                                                                                                                                                                                                                                            | Done check                                                                                                                                                                                                                  | Needs  |
| --- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | format: table, encoder, reader                                 | new in `kinds`; new types module in `ports`                                                                                                                                                                                                                      | names such as `acme/t7`, a path as code, control characters and unknown fields do not survive writing or reading; round trip                                                                                                | none   |
| 2   | settings                                                       | new section, schema, generated docs                                                                                                                                                                                                                              | settings tests                                                                                                                                                                                                              | none   |
| 3   | converter                                                      | new in `core`                                                                                                                                                                                                                                                    | golden files: overlapping, open, truncated and late spans, each order of answers; no original id, pid or wall time                                                                                                          | 1      |
| 4   | recorder, reading of files, sweep                              | new in `store`                                                                                                                                                                                                                                                   | full disk, short and slow write, deleted name, exit during a write, SIGKILL, symbolic links, loose modes: no throw, losses counted, no path in the warning                                                                  | 1, 2   |
| 5   | keeping and clearing                                           | new in `store`                                                                                                                                                                                                                                                   | the races of section 10 with their failing controls; every loss of a listed file is in the manifest; no hard links: refused with the cause; `trace.keptMax`; nothing left after clearing when no process records            | 4      |
| 6   | `traced` and the hc client use the new sink; the old type goes | `ports/runtime.ts`, `services/shared/`, `backend/`, the five empty sinks in the composition roots, the one in `scripts/bench/owner-world.ts` (which keeps the old method too, since the bench loads other trees), tests and test support that use the old events | overlapping calls keep their ids; a late answer is recorded; an error that hc answered has `late`, a broken connection has not                                                                                              | 1      |
| 7   | roots, retention, commands                                     | composition roots, `cli`, `services/retention.ts`, a port for the sweep like that of the journal                                                                                                                                                                 | off creates nothing; switched off after on, retention removes the live files; a child whose own settings say on stays off without its owner; on, a launch against the fake hc with a slow read exports a file that names it | 2 to 6 |

Slices 1 and 2 run in parallel, then 3, 4 and 6, then 5, then 7. Each is one commit, and all go into one pull request, so that no release has a setting or a command without effect.

**Later, in pull requests of their own:** spans for the steps of a launch (needs #472), and for the hooks and their queues, whose entries then need the record id. A hook that records must not load typebox, and first needs the measurement of section 2.

## 10. The race test

Eight writers with numbered events rotate small files many times a second (four files of 1500 bytes, about 0.3 s of history) while another process keeps the window at least 240 times for each variant of the first table, on macOS and two Node versions under load. Each writer reports its events to the checker through a channel of its own. The rule: a missing event is allowed only if it was in the oldest files of its writer, or in the memory of a writer that was killed. The control rotates before it appends.

| Variant                             | Events already written: expected, missing | Events in memory: expected, missing    | Control: missing from memory             |
| ----------------------------------- | ----------------------------------------- | -------------------------------------- | ---------------------------------------- |
| no disturbance                      | 149885, 6944 (oldest files)               | 5776, 0                                | 0 of 5852                                |
| a writer stopped across the keeping | 148259, 5194 (oldest files)               | 5773, 0                                | 176 of 5840                              |
| a writer killed during it           | 109185, 7133 (oldest files)               | 3542, 0; of the killed writer 508, 240 | 0 of 4334; of the killed writer 607, 328 |
| a writer started during it          | 112813, 1967 (oldest files)               | 4192, 0                                | 0 of 4297                                |

The control fails where the order matters, for a stopped writer. For events already written it cannot fail, because the oldest files vanish with either order. The share of these losses comes from the tiny files and says nothing about real ones.

Three rules of section 3 were tested with a control of their own, each with a stopped writer that goes on afterwards:

| Rule                                                                                                | Events in memory: expected, missing | Control: missing from memory                 |
| --------------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------- |
| The file exists from the start; the writer is stopped before its first flush                        | 7311, 0                             | file created at the first flush: 400 of 7248 |
| Append, then check the path; a sweep deletes all files of the stopped writer after they were linked | 6692, 0                             | check, then append: 861 of 6881              |
| The sweep spares the newest file of each process; it runs before the first listing                  | 3397, 0                             | nothing spared: 438 of 3454                  |
| The same; it runs between listing and links                                                         | 3337, 0                             | nothing spared: 433 of 3366                  |

The last two rows come from 200 keepings each on one Node version and a less busy machine; the others from at least 240. In the last two rows about a third of the written events were gone as well, all in older files that the sweep had deleted. The keeper had listed the files of all but 70 of the 33581 events missing in the last row, so the manifest can report them; it cannot report what was deleted before the first listing. A sweep at that moment therefore shortens a window without a notice, as the size limit would have done a moment later.
