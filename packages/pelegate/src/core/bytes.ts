// Derived from pi-herdsman (c) 2026 Jeffrey Boadi, Apache-2.0. Modified by pelegate contributors: only the byte count is kept.

const encoder = new TextEncoder();

export function utf8Bytes(content: string): number {
  return encoder.encode(content).length;
}
