export type JournalErrorCode =
  | "frame-too-large"
  | "empty-frame"
  | "bad-identity"
  | "bad-limits"
  | "short-write"
  | "segment-exists";

/** A journal operation that cannot proceed. The message names the cause and the action. */
export class JournalError extends Error {
  readonly code: JournalErrorCode;

  constructor(code: JournalErrorCode, message: string) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}
