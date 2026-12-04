import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { type Finding, isTestFile, lineCol, listTsFiles, walk } from "./check-util.ts";

const ANNOTATION = /\/\/\s*pelegate-protocol:\s*\S/;
const PARSE_FNS = new Set(["Number", "parseInt", "parseFloat"]);
const HINT =
  "move to src/settings/ (schema) or annotate a genuine protocol constant with `// pelegate-protocol: <reason>`";

function calleeName(callee: any): string | undefined {
  if (callee?.type === "Identifier") return callee.name;
  if (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Number" &&
    !callee.computed
  ) {
    return callee.property?.name;
  }
  return undefined;
}

function isStringish(arg: any): boolean {
  return (
    (arg?.type === "Literal" && typeof arg.value === "string") || arg?.type === "TemplateLiteral"
  );
}

/** Scan `srcDir` (the src/ root); src/settings/** and *.test.ts are exempt. */
export function checkLiterals(srcDir: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of listTsFiles(srcDir)) {
    const rel = relative(srcDir, file).split(sep).join("/");
    if (rel.startsWith("settings/") || isTestFile(file)) continue;
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n");
    const result = parseSync(file, source, { lang: "ts" });
    for (const err of result.errors) {
      findings.push({
        file,
        line: 1,
        col: 1,
        message: `parse error: ${err.message}; fix the syntax so the literal check can run`,
      });
    }
    const add = (offset: number, message: string, honorAnnotation: boolean) => {
      const { line, col } = lineCol(source, offset);
      if (honorAnnotation && ANNOTATION.test(lines[line - 1] ?? "")) return;
      findings.push({ file, line, col, message });
    };
    walk(result.program, (n) => {
      if (n.type === "Literal" && (typeof n.value === "number" || typeof n.value === "bigint")) {
        if (Number(n.value) === 0 || Number(n.value) === 1) return;
        add(n.start, `numeric literal ${n.raw ?? String(n.value)}; ${HINT}`, true);
      } else if (
        (n.type === "CallExpression" || n.type === "NewExpression") &&
        PARSE_FNS.has(calleeName(n.callee) ?? "") &&
        isStringish(n.arguments?.[0])
      ) {
        add(
          n.start,
          `string literal parsed as a number via ${calleeName(n.callee)}(); ${HINT}`,
          true,
        );
      } else if (n.type === "UnaryExpression" && n.operator === "+" && isStringish(n.argument)) {
        add(n.start, `string literal coerced to a number with unary +; ${HINT}`, true);
      }
    });
  }
  return findings;
}
