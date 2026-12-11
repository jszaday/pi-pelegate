// Constructors for the `Outcome` a service returns, so every failure carries a cause and an action.

import type { Outcome, ServiceError, ServiceErrorCode } from "../../ports/services.ts";

export type Failure = { ok: false; error: ServiceError };

export function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

/** A failed outcome; `message` states the cause, `action` what the caller should do next. */
export function fail(
  code: ServiceErrorCode,
  message: string,
  action: string,
  detail?: Readonly<Record<string, unknown>>,
): Failure {
  return {
    ok: false,
    error: { code, message, action, ...(detail === undefined ? {} : { detail }) },
  };
}
