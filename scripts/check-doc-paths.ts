// Path references in documentation (#131): every backtick-quoted path-like reference in the tracked Markdown must resolve in the tree.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type Finding, lineCol } from "./check-util.ts";

const SKIPPED_DIRS = new Set(["node_modules", "dist", ".git"]);
// Historical records name paths that existed at the time: a changelog entry or a survey of prior art is not a map of the tree.
export const HISTORICAL = new Set([
  "CHANGELOG.md",
  "packages/pelegate/CHANGELOG.md",
  "packages/pi-pelegate/CHANGELOG.md",
  "docs/prior-art.md",
]);

/**
 * Illustrative or generated paths that are deliberately not in the tree, keyed by the Markdown file
 * (repository-relative, "*" for any file). Add an entry only with a reason.
 */
export const IGNORED_REFERENCES: Record<string, readonly string[]> = {
  // Runtime locations and build output, not files of this repository.
  "*": [".pi/settings.json", ".claude/settings.json", "dist/"],
  // Data-root subdirectories created at runtime under the user's data directory.
  "docs/design.md": ["mailboxes/", "peers/", "evidence/", "locks/"],
  "docs/cli.md": ["claude-injections/", "claude-settled/"],
  // Named to say the launcher is deliberately not there.
  "docs/claude-plugin.md": ["bin/"],
  // The journal.mode default gate and the scan-mode bench checks, removed with scan mode in #320:
  // the design record names them as they were when the gate ran.
  "docs/design-mailbox-journal.md": [
    "scripts/bench/journal-default-gate.ts",
    "scripts/bench/default-gate-rule.ts",
    "test/bench-journal-default-gate.test.ts",
    "test/bench-sparse-history-journal-watch.test.ts",
  ],
};

export function listMarkdown(root: string, dir = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...listMarkdown(root, full));
    } else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
  return out.sort();
}

const FILE_EXTENSION = /\.(?:ts|mjs|json|md|sh|yml|yaml)$/;
// Characters that mark a span as a pattern, placeholder, option, URL or command rather than a path.
const NOT_A_PATH = /[\s<>*{}$:|=,()[\]"'~]|^[@.-]\/?$|^(?:@|-|https?)/;

/** The repository path a backtick span refers to, or undefined when the span is not path-like. */
export function pathReference(span: string): string | undefined {
  const bare = span.replace(/#.*$/, "").replace(/:\d+(?::\d+)?$/, "");
  if (bare === "" || NOT_A_PATH.test(bare)) return undefined;
  // Bare file names (state.json, settings.json) name runtime files as often as repository files, so only a path with a slash is checked.
  if (!bare.includes("/")) return undefined;
  const last = bare.split("/").pop()!;
  // A directory is named with a trailing slash; a file by its extension.
  if (!bare.endsWith("/") && !FILE_EXTENSION.test(last)) return undefined;
  return bare;
}

/** The directories a reference may be relative to: the document, the repository, and each package (and its src/), since docs name files by their in-package path. */
function bases(root: string, docDir: string): string[] {
  const packagesDir = join(root, "packages");
  const pkgs = existsSync(packagesDir)
    ? readdirSync(packagesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(packagesDir, e.name))
    : [];
  return [docDir, root, ...pkgs, ...pkgs.map((p) => join(p, "src"))];
}

function resolves(root: string, docDir: string, ref: string): boolean {
  const target = ref.replace(/^\.\//, "");
  return bases(root, docDir).some((base) => existsSync(join(base, target)));
}

/** Checks every Markdown file under `root`. */
export function checkDocPaths(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of listMarkdown(root)) {
    const rel = relative(root, file);
    if (HISTORICAL.has(rel)) continue;
    const ignored = new Set([
      ...(IGNORED_REFERENCES["*"] ?? []),
      ...(IGNORED_REFERENCES[rel] ?? []),
    ]);
    const source = readFileSync(file, "utf8");
    // Skip fenced blocks: they hold command transcripts and sample output, not references.
    const text = source.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (m) =>
      m.replace(/[^\n]/g, " "),
    );
    for (const m of text.matchAll(/`([^`\n]+)`/g)) {
      const ref = pathReference(m[1]!);
      if (ref === undefined || ignored.has(ref) || ignored.has(m[1]!)) continue;
      if (resolves(root, dirname(file), ref)) continue;
      const { line, col } = lineCol(source, m.index);
      findings.push({
        file,
        line,
        col,
        message: `\`${ref}\` does not exist in the tree: fix the path, or add it to IGNORED_REFERENCES in scripts/check-doc-paths.ts if it is illustrative.`,
      });
    }
  }
  return findings;
}
