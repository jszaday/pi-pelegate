import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

export interface Finding {
  file: string;
  line: number;
  col: number;
  message: string;
}

export function listTsFiles(root: string, dir = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(root, full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

export function isTestFile(file: string): boolean {
  return file.endsWith(".test.ts");
}

export function lineCol(source: string, offset: number): { line: number; col: number } {
  let line = 1;
  let last = -1;
  for (let i = source.indexOf("\n"); i !== -1 && i < offset; i = source.indexOf("\n", i + 1)) {
    line++;
    last = i;
  }
  return { line, col: offset - last };
}

/** Depth-first walk over every object with a string `type` field. */
export function walk(
  node: unknown,
  visit: (n: any, parent: any) => void,
  parent: any = null,
): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  if (typeof n.type === "string") {
    visit(n, parent);
    parent = n;
  }
  for (const key of Object.keys(n)) {
    if (key === "parent") continue;
    walk(n[key], visit, parent);
  }
}

export function formatFinding(f: Finding, cwd: string): string {
  return `${relative(cwd, f.file)}:${f.line}:${f.col}: ${f.message}`;
}
