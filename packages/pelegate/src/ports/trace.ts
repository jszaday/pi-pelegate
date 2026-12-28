// The trace port (docs/design-trace.md, section 4): what services and the hc client report about their
// operations, and the records of the trace files as kinds/trace-format.ts writes and returns them.
// Types only. Units are in the names: `Us` is whole microseconds, `Ms` whole milliseconds. Every
// `Us` value without another reference is a reading of the system's monotonic clock; every `Ms` value
// is wall-clock time since the Unix epoch.

import type { HcErrorKind, HcMethodName } from "./hc.ts";
import type { ServiceErrorCode } from "./services.ts";

/** An operation that a service wraps in `traced`: its source and its name. */
export type TraceServiceOp =
  | "child-runtime.start"
  | "child-runtime.stop"
  | "child-runtime.awaitOwner"
  | "child-runtime.notifyOwner"
  | "child-runtime.attachHandoff"
  | "delegation.delegate"
  | "delegation.resume"
  | "delegation.stop"
  | "delegation.closeAfterResult"
  | "inspection.listAgents"
  | "inspection.inspect"
  | "inspection.transcript"
  | "inspection.readEvidence"
  | "messaging.steer"
  | "messaging.interrupt"
  | "messaging.reply"
  | "messaging.answerToolCall"
  | "peers.list"
  | "peers.message"
  | "peers.gc"
  | "recovery.recover"
  | "recovery.collectGarbage"
  | "retention.sweep"
  | "retention.journal-sweep"
  | "status.refresh"
  | "status.scan";

/** A call to hc, `hc.hello` included. */
export type TraceHcOp = `hc.${HcMethodName}`;

/** Every operation that can be recorded. Closed: any other name is neither written nor read. */
export type TraceOp = TraceServiceOp | TraceHcOp;

export type TraceOutcome = "ok" | "error" | "aborted";

/** The mailbox's error codes. They live in store/, which ports may not import; a test compares them. */
export type TraceMailboxCode =
  | "MAILBOX_CLAIM_OCCUPIED"
  | "UNKNOWN_KIND"
  | "RECORD_INVALID"
  | "RECORD_TOO_LARGE"
  | "FILE_CORRUPT"
  | "PATH_UNMANAGED"
  | "SEQ_LOCK_BUSY";

/** The system error codes that are kept by name. */
export type TraceErrno =
  | "EACCES"
  | "EAGAIN"
  | "EBUSY"
  | "ECONNREFUSED"
  | "ECONNRESET"
  | "EDQUOT"
  | "EEXIST"
  | "EINVAL"
  | "EIO"
  | "EISDIR"
  | "ELOOP"
  | "EMFILE"
  | "ENAMETOOLONG"
  | "ENFILE"
  | "ENOENT"
  | "ENOMEM"
  | "ENOSPC"
  | "ENOTDIR"
  | "ENOTEMPTY"
  | "EPERM"
  | "EPIPE"
  | "EROFS"
  | "ESRCH"
  | "ESTALE"
  | "ETIMEDOUT"
  | "EXDEV";

/** An error code in a trace file. Every code outside the closed unions becomes `other`. */
export type TraceCode = ServiceErrorCode | HcErrorKind | TraceMailboxCode | TraceErrno | "other";

/** A terminal of this core, or `remote` for one of another machine, whose address names the machine. */
export type TraceTerminal = `t${number}` | "remote";

/** Ids that relate an operation to a run, a request, a mailbox record or a terminal, where known. */
export interface TraceFacts {
  run?: string;
  request?: string;
  record?: string;
  terminal?: string;
}

/** One running operation. No method throws. */
export interface TraceSpan {
  /** Ids that become known after the start. */
  add(facts: TraceFacts): void;
  /** hc only: the request was written to this connection. */
  sent(connection: number): void;
  /** hc only: hc answered with an error, or its answer came after the call had been given up. */
  answered(): void;
  end(outcome: TraceOutcome, code?: string): void;
}

export interface TraceSink {
  /** Gives the operation its id and reads the monotonic clock. Never throws. */
  start(op: TraceOp, facts?: TraceFacts): TraceSpan;
}

/**
 * One operation as the recorder holds it and hands it to the encoder, for a span line, an open line and
 * the head's list of open operations alike. Ids and codes are unchecked here; the encoder checks them.
 */
export interface TraceSpanRecord extends TraceFacts {
  /** Number within the process, never used twice. */
  id: number;
  op: TraceOp;
  startUs: number;
  /** Set when the operation has ended, together with `outcome`. */
  durationUs?: number;
  outcome?: TraceOutcome;
  /** The code of the error, never its message. */
  code?: string;
  /** hc only: number of the connection, set with `sentUs`. */
  connection?: number;
  /** hc only: from the start of the operation until its request was written. */
  sentUs?: number;
  /** hc only: from the start of the operation until `answered()`. */
  lateUs?: number;
}

/** What an open and an ended operation have in common, as the reader returns it. */
export interface TraceOperationFields {
  id: number;
  op: TraceOp;
  startUs: number;
  run?: string;
  request?: string;
  record?: string;
  terminal?: TraceTerminal;
  /** hc only, as is `sentUs`. */
  connection?: number;
  /** From `startUs` until the request was written. */
  sentUs?: number;
}

/** An operation that had not ended when the line was written. */
export interface TraceOpenLine extends TraceOperationFields {
  kind: "open";
}

/** An operation that has ended. */
export interface TraceSpanLine extends TraceOperationFields {
  kind: "span";
  durationUs: number;
  outcome: TraceOutcome;
  code?: TraceCode;
  /**
   * hc only: from `startUs` until hc answered with an error, or until an answer that came after the
   * call had been given up. A request was answered exactly if it ended `ok` or has this field.
   */
  lateUs?: number;
}

/** Written with each batch and after a late tick: relates the two clocks. */
export interface TraceClockLine {
  kind: "clock";
  /** The monotonic and the wall clock at the same moment. */
  monotonicUs: number;
  wallMs: number;
  /** How late the timer's tick was; 0 when it was on time or no tick led to the batch. */
  tickLateUs: number;
  /** Spans lost by this process so far. */
  lost: number;
}

export type TraceRole = "owner" | "child" | "hook" | "command";

/** Identifies one process: the parts that the names of all its files share. */
export interface TraceProcess {
  /** Start of the process by the wall clock. */
  startMs: number;
  pid: number;
  /** Random id of the process, a lowercase UUID; also the random part of the file name. */
  process: string;
}

/** The parts of a trace file's name. */
export interface TraceFileId extends TraceProcess {
  /** Counts up from 1 within the process. */
  number: number;
}

/** The first line of every file. */
export interface TraceHead extends TraceProcess {
  kind: "head";
  version: 1;
  role: TraceRole;
  /** Start of the process by the monotonic clock, so that it compares with `startUs` of a span. */
  startUs: number;
  /** The run, depth and terminal of the process itself, when it is an agent. */
  run?: string;
  depth?: number;
  terminal?: TraceTerminal;
  /** Lowercase hex SHA-256 of the host id, when it is known. */
  hostHash?: string;
  /** Lowercase hex SHA-256 of the boot id, where the system has one. */
  bootHash?: string;
  /** The operations that were open when the file was started. */
  open: TraceOpenLine[];
  /** Spans lost by this process before the file was started. */
  lost: number;
}

/** What the recorder hands to the encoder for a head. */
export type TraceHeadRecord = Omit<TraceHead, "kind" | "version" | "terminal" | "open"> & {
  terminal?: string;
  open: readonly TraceSpanRecord[];
};

export type TraceClockRecord = Omit<TraceClockLine, "kind">;

/** One trace file as the reader returns it. */
export interface TraceFile {
  head: TraceHead;
  /**
   * One line for each operation id, in the order in which the ids first appear. The open operations of
   * the head count as open lines that come before all others.
   */
  operations: (TraceSpanLine | TraceOpenLine)[];
  clocks: TraceClockLine[];
  /** Lines that were not empty and could not be used, such as a torn one. */
  skipped: number;
}

/** Why a file is refused: another format version, or no usable first line. */
export type TraceRefusal = "version" | "invalid";

export type TraceFileRead = { ok: true; file: TraceFile } | { ok: false; reason: TraceRefusal };

/** File numbers that are missing between two known ones; both ends are missing too. */
export interface TraceGap {
  from: number;
  to: number;
}

/** What a kept window holds of one process. The numbers are those of the file names. */
export interface TraceManifestProcess extends TraceProcess {
  files: number[];
  /** Files that were listed but had vanished before the link. */
  vanished: number[];
  gaps: TraceGap[];
}

export interface TraceManifest {
  version: 1;
  /** When the window was kept. */
  keptMs: number;
  processes: TraceManifestProcess[];
}

/** What the process that keeps a window hands to the encoder. */
export type TraceManifestRecord = Omit<TraceManifest, "version">;

export type TraceManifestRead =
  | { ok: true; manifest: TraceManifest }
  | { ok: false; reason: TraceRefusal };
