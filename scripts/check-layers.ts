import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { type Finding, isTestFile, lineCol, listTsFiles, walk } from "./check-util.ts";
import * as defaultConfig from "./layers.config.ts";

export type LayersConfig = Pick<
  typeof defaultConfig,
  | "LAYER_PATHS"
  | "PACKAGES"
  | "PACKAGE_DEPS"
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

/** The layer of `rel` (a path relative to the src/ of package `pkg`), or undefined. */
export function classify(
  rel: string,
  config: LayersConfig = defaultConfig,
  pkg = "pelegate",
): string | undefined {
  const key = `${pkg}/${rel}`;
  for (const [layer, paths] of Object.entries(config.LAYER_PATHS)) {
    for (const p of paths) {
      if (p.endsWith("/") ? key.startsWith(p) : key === p) return layer;
    }
  }
  return undefined;
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Resolves `subpath` (`./ports/x`) through a package.json `exports` map of plain string targets,
 * longest matching prefix first; returns the target path (`./src/ports/x.ts`) or undefined.
 */
function resolveExport(exportsMap: Record<string, unknown>, subpath: string): string | undefined {
  let best: { target: string; prefixLength: number } | undefined;
  for (const [key, target] of Object.entries(exportsMap)) {
    if (typeof target !== "string") continue;
    const star = key.indexOf("*");
    if (star < 0) {
      if (key === subpath) return target;
      continue;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      subpath.length >= key.length - 1 &&
      (best === undefined || prefix.length > best.prefixLength)
    ) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      best = { target: target.replace("*", matched), prefixLength: prefix.length };
    }
  }
  return best?.target;
}

export interface CheckLayersOptions {
  /** The package whose src/ is scanned (a key of PACKAGES); default "pelegate". */
  pkg?: string;
  /** Repository root, where packages/<name>/package.json is found. */
  repoRoot?: string;
}

type ImportKind = { spec: string; offset: number; typeOnly: boolean; dynamic?: boolean };

function isTypeOnlyDecl(n: any, kindField: "importKind" | "exportKind"): boolean {
  if (n[kindField] === "type") return true;
  const specs = n.specifiers ?? [];
  return specs.length > 0 && specs.every((s: any) => s[kindField] === "type");
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self"]);

/** The name a member or property key spells: `a.env`, `a["env"]` or a[`env`]; undefined when it is computed at run time. */
function keyName(key: any, computed: boolean): unknown {
  if (!computed) return key?.name ?? key?.value;
  return key?.type === "TemplateLiteral" && key.expressions.length === 0
    ? key.quasis[0].value.cooked
    : key?.value;
}

/** `process` or `globalThis.process` (also `global`/`self`). */
function isProcessRef(n: any): boolean {
  if (n?.type === "Identifier") return n.name === "process";
  if (n?.type !== "MemberExpression" || !n.object) return false;
  const prop = keyName(n.property, n.computed);
  return n.object.type === "Identifier" && GLOBAL_OBJECTS.has(n.object.name) && prop === "process";
}

function isEnvProperty(p: any): boolean {
  return p.type === "Property" && keyName(p.key, p.computed) === "env";
}

/** The layers whose rule allows node:* imports, from the config, for the error message. */
function nodeLayers(config: LayersConfig): string {
  return Object.entries(config.LAYER_RULES)
    .filter(([, rule]) => rule.node)
    .map(([name]) => name)
    .join(", ");
}

/** Scan `srcDir` (the src/ root of package `options.pkg`). Test files are exempt. */
export function checkLayers(
  srcDir: string,
  config: LayersConfig = defaultConfig,
  options: CheckLayersOptions = {},
): Finding[] {
  const pkg = options.pkg ?? "pelegate";
  const repoRoot = options.repoRoot ?? REPO_ROOT;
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
    const layer = classify(rel, config, pkg);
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
      } else if (n.type === "TSImportType") {
        // `import("x").Y` or `typeof import("x")` in a type position; the parser rejects a non-literal specifier.
        imports.push({ spec: n.source.value, offset: n.start, typeOnly: true });
      } else if (n.type === "TSExternalModuleReference") {
        // `import type a = require("x")`.
        imports.push({
          spec: n.expression.value,
          offset: n.start,
          typeOnly: parent?.importKind === "type",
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
        if (keyName(n.property, n.computed) === "env" && !rule.env)
          reportEnv(n.start, `process.env read`);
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

    const checkEdge = (
      targetLayer: string | undefined,
      spec: string,
      imp: ImportKind,
      where: number,
    ) => {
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
    };

    /** An import of another workspace package: allowed only if listed, and only through its exports. */
    const checkPackageImport = (spec: string, imp: ImportKind, where: number): boolean => {
      const target = Object.entries(config.PACKAGES).find(
        ([, { npmName }]) => spec === npmName || spec.startsWith(`${npmName}/`),
      );
      if (!target) return false;
      const [targetPkg, { npmName }] = target;
      if (targetPkg === pkg) {
        report(where, `"${spec}" is this package importing itself by name; use a relative import`);
        return true;
      }
      if (!config.PACKAGE_DEPS[pkg]?.includes(targetPkg)) {
        report(
          where,
          `package boundary: ${pkg} may not import "${spec}" (package ${targetPkg}); ${pkg} depends on ${config.PACKAGE_DEPS[pkg]?.join(", ") || "no workspace package"}`,
        );
        return true;
      }
      let exportsMap: Record<string, unknown>;
      try {
        const manifest = JSON.parse(
          readFileSync(join(repoRoot, "packages", targetPkg, "package.json"), "utf8"),
        ) as { exports?: Record<string, unknown> };
        exportsMap = manifest.exports ?? {};
      } catch (error) {
        report(
          where,
          `cannot read packages/${targetPkg}/package.json: ${(error as Error).message}`,
        );
        return true;
      }
      const subpath = spec === npmName ? "." : `.${spec.slice(npmName.length)}`;
      const file = resolveExport(exportsMap, subpath);
      if (file === undefined) {
        report(
          where,
          `"${spec}" is not in the exports of ${targetPkg}; import only its published subpaths, or add the subpath to packages/${targetPkg}/package.json deliberately`,
        );
      } else if (file === "./package.json") {
        // The manifest is data, not a layer.
      } else if (!file.startsWith("./src/")) {
        report(
          where,
          `"${spec}" resolves to ${file}, outside ${targetPkg}'s src/; src may not import it`,
        );
      } else {
        checkEdge(classify(file.slice("./src/".length), config, targetPkg), spec, imp, where);
      }
      return true;
    };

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
            report(
              where,
              `import "${spec}" escapes the src/ of package ${pkg}; keep imports inside src/, and reach another workspace package only through its exports (package boundary)`,
            );
          }
          continue;
        }
        checkEdge(classify(target, config, pkg), spec, imp, where);
        continue;
      }
      // Bare specifier.
      if (checkPackageImport(spec, imp, where)) continue;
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
            `"${spec}" imported in layer "${layer}"; node:* is allowed only in ${nodeLayers(config)}, so reach it through a port`,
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
