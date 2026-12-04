import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { type Finding, isTestFile, lineCol, listTsFiles, walk } from "./check-util.ts";
import * as defaultConfig from "./layers.config.ts";

export type LayersConfig = Pick<
  typeof defaultConfig,
  | "LAYER_PATHS"
  | "LAYER_RULES"
  | "PORT_VALUE_ALLOWLIST"
  | "PI_PACKAGES"
  | "TYPEBOX_PACKAGES"
  | "TEST_ONLY_DIRS"
>;

const NODE_BUILTINS = new Set(builtinModules);
const TYPE_DECLS = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSModuleDeclaration",
]);

export function classify(rel: string, config: LayersConfig = defaultConfig): string | undefined {
  for (const [layer, paths] of Object.entries(config.LAYER_PATHS)) {
    for (const p of paths) {
      if (p.endsWith("/") ? rel.startsWith(p) : rel === p) return layer;
    }
  }
  return undefined;
}

type ImportKind = { spec: string; offset: number; typeOnly: boolean; dynamic?: boolean };

function isTypeOnlyDecl(n: any, kindField: "importKind" | "exportKind"): boolean {
  if (n[kindField] === "type") return true;
  const specs = n.specifiers ?? [];
  return specs.length > 0 && specs.every((s: any) => s[kindField] === "type");
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self"]);

/** `process` or `globalThis.process` (also `global`/`self`). */
function isProcessRef(n: any): boolean {
  if (n?.type === "Identifier") return n.name === "process";
  if (n?.type !== "MemberExpression" || !n.object) return false;
  const prop = n.computed ? n.property?.value : n.property?.name;
  return n.object.type === "Identifier" && GLOBAL_OBJECTS.has(n.object.name) && prop === "process";
}

function isEnvProperty(p: any): boolean {
  if (p.type !== "Property") return false;
  const key = p.computed ? p.key?.value : (p.key?.name ?? p.key?.value);
  return key === "env";
}

/** Scan `srcDir` (the src/ root). Test files are exempt. */
export function checkLayers(srcDir: string, config: LayersConfig = defaultConfig): Finding[] {
  const findings: Finding[] = [];
  const srcRoot = resolve(srcDir);
  for (const file of listTsFiles(srcRoot)) {
    if (isTestFile(file)) continue;
    const rel = relative(srcRoot, file).split(sep).join("/");
    const source = readFileSync(file, "utf8");
    const report = (offset: number, message: string) => {
      findings.push({
        file,
        line: lineCol(source, offset).line,
        col: lineCol(source, offset).col,
        message,
      });
    };
    const layer = classify(rel, config);
    if (!layer) {
      report(
        0,
        `file is not in any layer; add its path to LAYER_PATHS in scripts/layers.config.ts (or move it into an existing layer directory)`,
      );
      continue;
    }
    const rule = config.LAYER_RULES[layer];
    if (!rule) {
      report(
        0,
        `layer "${layer}" has no entry in LAYER_RULES; add one in scripts/layers.config.ts`,
      );
      continue;
    }
    const parsed = parseSync(file, source, { lang: "ts" });
    for (const err of parsed.errors)
      report(0, `parse error: ${err.message}; fix the syntax so the layer check can run`);

    const reportEnv = (offset: number, what: string) =>
      report(
        offset,
        `${what} in layer "${layer}"; only adapters and composition roots may read the environment, so inject the values through a port (e.g. SelfIdentity/Env)`,
      );
    const imports: ImportKind[] = [];
    const portsRuntimeAllowed = config.PORT_VALUE_ALLOWLIST.includes(rel);
    walk(parsed.program, (n, parent) => {
      if (n.type === "ImportDeclaration") {
        imports.push({
          spec: n.source.value,
          offset: n.start,
          typeOnly: isTypeOnlyDecl(n, "importKind"),
        });
      } else if (
        (n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") &&
        n.source
      ) {
        imports.push({
          spec: n.source.value,
          offset: n.start,
          typeOnly:
            n.type === "ExportAllDeclaration"
              ? n.exportKind === "type"
              : isTypeOnlyDecl(n, "exportKind"),
        });
      } else if (n.type === "ImportExpression") {
        if (n.source?.type === "Literal" && typeof n.source.value === "string") {
          imports.push({ spec: n.source.value, offset: n.start, typeOnly: false, dynamic: true });
        } else {
          report(
            n.start,
            `dynamic import with a non-literal specifier cannot be checked; use a string literal specifier`,
          );
        }
      } else if (n.type === "MemberExpression" && isProcessRef(n.object)) {
        const prop = n.computed ? n.property?.value : n.property?.name;
        if (prop === "env" && !rule.env) reportEnv(n.start, `process.env read`);
      } else if (n.type === "VariableDeclarator" && isProcessRef(n.init)) {
        if (n.id?.type === "ObjectPattern" && n.id.properties.some(isEnvProperty) && !rule.env)
          reportEnv(n.start, `process.env destructured`);
      } else if (
        n.type === "CallExpression" &&
        n.callee?.type === "Identifier" &&
        n.callee.name === "require" &&
        n.arguments?.[0]?.type === "Literal"
      ) {
        imports.push({
          spec: String(n.arguments[0].value),
          offset: n.start,
          typeOnly: false,
          dynamic: true,
        });
      }
      if (rule.typesOnly && !portsRuntimeAllowed && parent?.type === "Program") {
        const t = n.type;
        const ok =
          t === "ImportDeclaration" ||
          TYPE_DECLS.has(t) ||
          (t === "ExportNamedDeclaration" &&
            (n.declaration
              ? TYPE_DECLS.has(n.declaration.type)
              : isTypeOnlyDecl(n, "exportKind"))) ||
          (t === "ExportAllDeclaration" && n.exportKind === "type");
        if (!ok) {
          report(
            n.start,
            `runtime code (${t}) in types-only layer "${layer}"; ports hold only types, so move it to the implementing layer or list the file in PORT_VALUE_ALLOWLIST if it is a constant table`,
          );
        }
      }
    });

    for (const imp of imports) {
      const where = imp.offset;
      const spec = imp.spec;
      if (spec.startsWith(".")) {
        const target = relative(srcRoot, resolve(dirname(file), spec))
          .split(sep)
          .join("/");
        if (target.startsWith("..")) {
          const outsideTop = relative(dirname(srcRoot), resolve(dirname(file), spec)).split(sep)[0];
          if (config.TEST_ONLY_DIRS.includes(outsideTop ?? "")) {
            report(
              where,
              `src imports test code ("${spec}"); src may never depend on ${outsideTop}/, so move the shared code into src/ or the test into test/`,
            );
          } else {
            report(where, `import "${spec}" escapes src/; keep all imports inside src/`);
          }
          continue;
        }
        const targetLayer = classify(target, config);
        if (!targetLayer) {
          report(
            where,
            `import "${spec}" targets a file in no layer; add it to LAYER_PATHS in scripts/layers.config.ts`,
          );
        } else if (targetLayer !== layer) {
          if (rule.imports.includes(targetLayer)) {
            if (rule.typesOnly && !imp.typeOnly) {
              report(
                where,
                `value import of "${spec}" in types-only layer "${layer}"; use \`import type\``,
              );
            }
          } else if (rule.typeImports?.includes(targetLayer)) {
            if (!imp.typeOnly) {
              report(
                where,
                `layer "${layer}" may import layer "${targetLayer}" only as a type ("${spec}"); use \`import type\``,
              );
            }
          } else {
            report(
              where,
              `forbidden import: layer "${layer}" -> "${targetLayer}" ("${spec}"); route through a port in src/ports/ or amend the edge table in scripts/layers.config.ts`,
            );
          }
        }
        continue;
      }
      // Bare specifier.
      const isNode = spec.startsWith("node:") || NODE_BUILTINS.has(spec.split("/")[0] ?? "");
      const isPi = config.PI_PACKAGES.some((p) => spec.startsWith(p));
      const isTypebox = config.TYPEBOX_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`));
      const strictly = (mode: "none" | "type" | "any") =>
        mode === "any" || (mode === "type" && imp.typeOnly);
      if (isNode) {
        if (!rule.env && (spec === "process" || spec === "node:process"))
          reportEnv(where, `"${spec}" imported (the process module exposes env)`);
        if (!rule.node)
          report(
            where,
            `"${spec}" imported in layer "${layer}"; node:* is allowed only in settings, backend, store, definitions, adapters and roots, so reach it through a port`,
          );
        else if (rule.typesOnly && !imp.typeOnly)
          report(
            where,
            `value import of "${spec}" in types-only layer "${layer}"; use \`import type\``,
          );
      } else if (isPi) {
        if (!strictly(rule.pi))
          report(
            where,
            `${rule.pi === "type" ? "value import" : "import"} of pi package "${spec}" in layer "${layer}"; ${rule.pi === "type" ? "use `import type`" : "only adapters and roots may import pi (type-only in tools/child-tools/commands/ui)"}`,
          );
      } else if (isTypebox) {
        if (!strictly(rule.typebox))
          report(
            where,
            `${rule.typebox === "type" ? "value import" : "import"} of "${spec}" in layer "${layer}"; ${rule.typebox === "type" ? "use `import type`" : "this layer may not depend on typebox"}`,
          );
      } else if (!rule.otherPackages) {
        report(
          where,
          `package "${spec}" imported in layer "${layer}"; third-party packages are allowed only in composition roots, so wrap it behind a port or amend scripts/layers.config.ts`,
        );
      }
    }
  }
  return findings;
}
