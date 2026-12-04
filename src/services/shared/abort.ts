// Recognition of an aborted operation: a DOM/Node AbortError or an HcError of kind `aborted`.

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || (error as { kind?: unknown }).kind === "aborted";
}
