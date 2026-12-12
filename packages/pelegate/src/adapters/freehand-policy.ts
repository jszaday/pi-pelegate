// A best-effort command policy for FreeHand children (docs/cli.md, "FreeHand command policy"). Pure:
// it reads a shell command string and decides, from the text alone, whether to refuse it. It is NOT a
// sandbox: it cannot see what a script, interpreter (`python -c`), symlink, or an expansion it cannot
// resolve does, and a determined model can get around it. Two rules, each switchable per definition:
// writes outside the working directory and the temp dirs, and network tools.

import { posix } from "node:path";

export interface FreehandPolicyOptions {
  /** Directory the command starts in (FreeHand's working directory). */
  cwd: string;
  /** `$HOME`, for `~` and `$HOME`. */
  home?: string;
  /** Directories writes may go to besides `cwd` (the temp dirs). */
  allowedDirs: readonly string[];
  /** Variables the policy may expand (`TMPDIR`, ...). */
  vars?: Readonly<Record<string, string>>;
  /** Refuse writes outside `cwd` and `allowedDirs`. */
  confineWrites: boolean;
  /** Refuse network tools. */
  denyNetwork: boolean;
}

export type PolicyRule = "writes" | "network" | "unparsed";

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; rule: PolicyRule; reason: string };

class Refusal extends Error {
  readonly rule: PolicyRule;
  constructor(rule: PolicyRule, message: string) {
    super(message);
    this.rule = rule;
  }
}

const MAX_DEPTH = 8; // pelegate-protocol: nesting depth of sh -c / $(...) the policy follows; deeper is refused
const PAIR = 2; // pelegate-protocol: width of a two-character shell token (`$(`, an escape pair, `-t`), or a minimum of two operands
const TRIPLE = 3; // pelegate-protocol: width of the arithmetic opener `$((`
const NAME_WINDOW = 80; // pelegate-protocol: longest variable name the tokenizer looks at
const REDIR_WINDOW = 6; // pelegate-protocol: longest redirection operator with its fd, such as `2>>` or `&>>`
const SHOWN_CHARS = 120; // pelegate-protocol: characters of a target quoted back in a refusal
const MAX_REASON = 900; // pelegate-protocol: FreeHand returns at most 1000 characters of a refusal to the model

/** Evaluates `command`; never throws for a command it cannot follow (that is a refusal, not an exception). */
export function evaluateCommand(command: string, options: FreehandPolicyOptions): PolicyDecision {
  try {
    const state: State = { base: options.cwd, baseKnown: true, vars: new Map() };
    checkString(command, options, state, 0);
    return { allowed: true };
  } catch (error) {
    if (error instanceof Refusal)
      return { allowed: false, rule: error.rule, reason: error.message.slice(0, MAX_REASON) };
    throw error;
  }
}

interface State {
  base: string;
  /** False after a `cd` the policy could not resolve: relative targets can no longer be placed. */
  baseKnown: boolean;
  vars: Map<string, string>;
  opts?: FreehandPolicyOptions;
}

/** A shell word after unquoting. `cut` is where a glob or an expansion the policy could not resolve begins. */
interface Word {
  text: string;
  cut?: number;
  unknown: boolean;
}

type Token =
  | { kind: "word"; word: Word }
  | { kind: "op"; op: string }
  | { kind: "redir"; op: string; fd: string };

const NETWORK_TOOLS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "telnet",
  "ftp",
  "tftp",
  "lftp",
  "aria2c",
  "http",
  "https",
  "xh",
  "nmap",
]);
const PKG_INSTALL: Record<string, readonly string[]> = {
  npm: ["install", "i", "add", "ci", "update", "upgrade", "exec", "x"],
  pnpm: ["install", "i", "add", "update", "up", "dlx"],
  yarn: ["install", "add", "up", "upgrade", "dlx"],
  bun: ["install", "i", "add", "update", "x"],
  npx: ["*"],
  pip: ["install", "download", "wheel"],
  pip3: ["install", "download", "wheel"],
  pipx: ["install", "run", "upgrade"],
  uv: ["pip", "add", "sync"],
  poetry: ["install", "add", "update"],
  cargo: ["install", "fetch", "add", "update"],
  go: ["get", "install"],
  gem: ["install", "update"],
  apt: ["install", "update", "upgrade", "download"],
  "apt-get": ["install", "update", "upgrade", "download"],
  dnf: ["install", "update", "upgrade", "download"],
  yum: ["install", "update", "upgrade", "download"],
  brew: ["install", "update", "upgrade", "fetch"],
  docker: ["pull", "push", "login"],
  podman: ["pull", "push", "login"],
};
const GIT_REMOTE = new Set(["clone", "fetch", "pull", "push", "ls-remote"]);
const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "nohup",
  "time",
  "command",
  "exec",
  "builtin",
  "nice",
  "timeout",
  "stdbuf",
  "setsid",
  "xargs",
]);
const ESCALATION = new Set(["sudo", "doas", "su", "pkexec"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set([
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "}",
  "time",
  "coproc",
]);
/** Commands whose every non-option argument is written or removed. */
const ALL_ARGS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "touch",
  "mkdir",
  "truncate",
  "mkfifo",
  "gzip",
  "gunzip",
  "bzip2",
  "bunzip2",
  "xz",
  "unxz",
  "mv",
  "tee",
  "patch",
]);
const OWNER_FIRST = new Set(["chmod", "chown", "chgrp"]);
const LAST_ARG = new Set(["cp", "install", "ln", "rsync", "zip"]);
const VALUE_OPTS: Record<string, string> = {
  touch: "rdt",
  truncate: "rs",
  mkdir: "m",
  rm: "",
  cp: "tSTZ",
  mv: "tSTZ",
  install: "tSTZmogS",
  ln: "tST",
  rsync: "eT",
  zip: "bnt",
  patch: "pdoirFV",
  gzip: "S",
  xz: "",
  tee: "",
};
const SAFE_DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero"]);

function refuse(rule: PolicyRule, message: string): never {
  throw new Refusal(rule, message);
}

// ------------------------------------------------------------------ tokenizer

const OPS = ["&&", "||", "|&", ";;", ";", "|", "&", "\n", "(", ")"];
const REDIR = /^(?<fd>\d*|&)(?<op>>>|>\||>&|>|<<<|<<-|<<|<&|<>|<)/;

/**
 * Splits `src` into words and operators. `emit` gets the tokens of each simple command as soon as its
 * end is seen, so assignments take effect before the commands that follow; `nest` gets the text of
 * each command or process substitution as it is found.
 */
function tokenize(
  src: string,
  state: State,
  emit: (tokens: Token[]) => void,
  nest: (text: string) => void,
): void {
  const tokens: Token[] = [];
  const boundary = () => emit(tokens.splice(0));
  const heredocs: { delim: string; strip: boolean }[] = [];
  let i = 0;
  let word: Word | undefined;
  let quotedAny = false;
  const push = (text: string, unknown = false, glob = false) => {
    word ??= { text: "", unknown: false };
    if ((unknown || glob) && word.cut === undefined) word.cut = word.text.length;
    if (unknown) word.unknown = true;
    word.text += text;
  };
  const flush = () => {
    if (word !== undefined || quotedAny)
      tokens.push({ kind: "word", word: word ?? { text: "", unknown: false } });
    word = undefined;
    quotedAny = false;
  };
  const matching = (from: number): number => {
    // index just after the `)` closing a `(` that is already consumed; quotes skipped
    let depth = 1;
    let j = from;
    while (j < src.length && depth > 0) {
      const c = src[j]!;
      if (c === "\\") j++;
      else if (c === "'") j = src.indexOf("'", j + 1) < 0 ? src.length : src.indexOf("'", j + 1);
      else if (c === '"') {
        j++;
        while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? PAIR : 1;
      } else if (c === "(") depth++;
      else if (c === ")") depth--;
      j++;
    }
    if (depth > 0) refuse("unparsed", "an unbalanced parenthesis in the command");
    return j;
  };
  const variable = (name: string): string | undefined => {
    if (state.vars.has(name)) return state.vars.get(name);
    return (
      state.opts?.vars?.[name] ??
      (name === "HOME" ? state.opts?.home : name === "PWD" ? state.base : undefined)
    );
  };
  const expand = (inDouble: boolean) => {
    // at src[i] === "$"
    const next = src[i + 1];
    if (next === "(") {
      if (src[i + PAIR] === "(") {
        const end = matching(i + TRIPLE);
        push("", true); // arithmetic: value unknown
        i = end;
        return;
      }
      const end = matching(i + PAIR);
      nest(src.slice(i + PAIR, end - 1));
      push("", true);
      i = end;
      return;
    }
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(src.slice(i, i + NAME_WINDOW));
    const plain = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(src.slice(i, i + NAME_WINDOW));
    const m = braced ?? plain;
    if (m === null) {
      if (next === "{") {
        const close = src.indexOf("}", i);
        push("", true);
        i = close < 0 ? src.length : close + 1;
      } else if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
        push("", true);
        i += PAIR;
      } else {
        push("$");
        i++;
      }
      return;
    }
    const value = variable(m[1]!);
    if (value === undefined) push("", true);
    else push(value);
    i += m[0].length;
    void inDouble;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n" && heredocs.length > 0) {
      flush();
      boundary();
      i++;
      for (const h of heredocs) {
        for (;;) {
          if (i >= src.length) break;
          let end = src.indexOf("\n", i);
          if (end < 0) end = src.length;
          const line = src.slice(i, end);
          i = Math.min(end + 1, src.length);
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    if (c === "\\") {
      if (src[i + 1] === "\n") i += PAIR;
      else {
        push(src[i + 1] ?? "");
        i += PAIR;
      }
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) refuse("unparsed", "an unterminated single quote in the command");
      push(src.slice(i + 1, end));
      quotedAny = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      quotedAny = true;
      i++;
      for (;;) {
        if (i >= src.length) refuse("unparsed", "an unterminated double quote in the command");
        const d = src[i]!;
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\" && i + 1 < src.length) {
          const e = src[i + 1]!;
          push('"\\$`\n'.includes(e) ? (e === "\n" ? "" : e) : `\\${e}`);
          i += PAIR;
        } else if (d === "$") expand(true);
        else if (d === "`") {
          const end = src.indexOf("`", i + 1);
          if (end < 0) refuse("unparsed", "an unterminated backtick in the command");
          nest(src.slice(i + 1, end));
          push("", true);
          i = end + 1;
        } else {
          push(d);
          i++;
        }
      }
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end < 0) refuse("unparsed", "an unterminated backtick in the command");
      nest(src.slice(i + 1, end));
      push("", true);
      i = end + 1;
      continue;
    }
    if (c === "$") {
      expand(false);
      continue;
    }
    if (c === "#" && word === undefined && !quotedAny) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === " " || c === "\t") {
      flush();
      i++;
      continue;
    }
    if ((c === "<" || c === ">") && src[i + 1] === "(") {
      const end = matching(i + PAIR);
      nest(src.slice(i + PAIR, end - 1));
      push("", true);
      i = end;
      continue;
    }
    const redir = REDIR.exec(src.slice(i, i + REDIR_WINDOW));
    if (redir !== null && !(/^\d+$/.test(redir.groups!.fd!) && word !== undefined)) {
      const fd = redir.groups!.fd!;
      flush();
      const op = redir.groups!.op!;
      tokens.push({ kind: "redir", op, fd });
      i += redir[0].length;
      if (op === "<<" || op === "<<-") {
        // the delimiter is the next word; its body starts after the line's end
        while (src[i] === " " || src[i] === "\t") i++;
        const m = /^(?:'(?<single>[^']*)'|"(?<double>[^"]*)"|(?<bare>[^\s;&|()<>]+))/.exec(
          src.slice(i),
        );
        if (m === null) refuse("unparsed", "a here-document without a delimiter");
        heredocs.push({
          delim: m.groups!.single ?? m.groups!.double ?? m.groups!.bare!,
          strip: op === "<<-",
        });
        i += m[0].length;
        tokens.pop();
      }
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op !== undefined) {
      flush();
      boundary();
      i += op.length;
      continue;
    }
    if (c === "~" && word === undefined && !quotedAny) {
      const m = /^~(?=\/|$|[\s;&|()])/.exec(src.slice(i));
      if (m !== null) {
        const home = state.opts?.home;
        if (home === undefined) push("", true);
        else push(home);
        i++;
        continue;
      }
      push("", true); // ~user
      i++;
      continue;
    }
    if (c === "*" || c === "?" || c === "[") {
      push(c, false, true);
      i++;
      continue;
    }
    if (c === "{" && src.indexOf("}", i) > 0 && /^\{[^\s{}]*,[^\s{}]*\}/.test(src.slice(i))) {
      push(c, false, true); // brace expansion
      i++;
      continue;
    }
    push(c);
    i++;
  }
  flush();
  boundary();
}

// ------------------------------------------------------------------ evaluation

interface Ctx {
  o: FreehandPolicyOptions;
  state: State;
  depth: number;
}

function checkString(src: string, o: FreehandPolicyOptions, state: State, depth: number): void {
  if (depth > MAX_DEPTH)
    refuse(
      "unparsed",
      `the command nests shells or substitutions deeper than ${MAX_DEPTH} levels, which the policy cannot follow`,
    );
  state.opts = o;
  const ctx: Ctx = { o, state, depth };
  const simple = (tokens: Token[]) => {
    const words: Word[] = [];
    const redirs: { op: string; fd: string; target: Word | undefined }[] = [];
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t]!;
      if (tok.kind === "word") words.push(tok.word);
      else if (tok.kind === "redir") {
        const next = tokens[t + 1];
        const target = next?.kind === "word" ? next.word : undefined;
        if (target !== undefined) t++;
        redirs.push({ op: tok.op, fd: tok.fd, target });
      }
    }
    if (words.length > 0 || redirs.length > 0) checkSimple(words, redirs, ctx);
  };
  tokenize(src, state, simple, (inner) => checkString(inner, o, state, depth + 1));
}

const isOption = (w: Word) => w.text.startsWith("-") && w.text.length > 1 && !w.unknown;

function checkSimple(
  allWords: Word[],
  redirs: { op: string; fd: string; target: Word | undefined }[],
  ctx: Ctx,
): void {
  const { o, state } = ctx;
  for (const r of o.confineWrites ? redirs : []) {
    if (
      r.op === ">" ||
      r.op === ">>" ||
      r.op === ">|" ||
      r.op === "<>" ||
      (r.op === ">&" && r.target !== undefined && !/^(\d+|-)$/.test(r.target.text))
    ) {
      if (r.target === undefined) refuse("unparsed", "a redirection without a target");
      writeTarget(r.target, `redirection ${r.fd}${r.op}`, ctx);
    }
  }
  let words = allWords.slice();
  // leading assignments and shell keywords
  const assigned: [string, Word][] = [];
  for (;;) {
    const w = words[0];
    if (w === undefined) break;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w.text);
    if (KEYWORDS.has(w.text) && !w.unknown) words.shift();
    else if (m !== null && (w.cut === undefined || w.cut > m[0].length - 1)) {
      assigned.push([
        m[1]!,
        {
          ...w,
          text: w.text.slice(m[0].length),
          ...(w.cut !== undefined ? { cut: w.cut - m[0].length } : {}),
        },
      ]);
      words.shift();
    } else break;
  }
  if (words.length === 0) {
    for (const [name, value] of assigned)
      if (!value.unknown && value.cut === undefined) state.vars.set(name, value.text);
    return;
  }
  const first = words[0]!;
  if (first.unknown || first.cut !== undefined) {
    // the command name itself is an expansion: nothing to match on, and it may be anything
    return;
  }
  const declares = ["export", "declare", "local", "readonly", "typeset"].includes(first.text);
  if (declares) {
    for (const w of words.slice(1)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w.text);
      if (m !== null && !w.unknown && w.cut === undefined)
        state.vars.set(m[1]!, w.text.slice(m[0].length));
    }
    return;
  }
  runCommand(words, ctx);
}

function runCommand(words: Word[], ctx: Ctx): void {
  const { o, state } = ctx;
  const name = posix.basename(words[0]!.text);
  let args = words.slice(1);
  if (ESCALATION.has(name) && o.confineWrites)
    refuse(
      "writes",
      `${name} runs the rest of the command with other privileges, so the policy cannot check where it writes`,
    );
  if (WRAPPERS.has(name)) {
    // peel the wrapper and its options, then check what it runs
    let i = 0;
    const takes: Record<string, string> = {
      nice: "n",
      timeout: "ks",
      stdbuf: "ioe",
      xargs: "IndPELsa",
      env: "uCS",
      sudo: "ugCDhpRrT",
      doas: "uC",
    };
    while (i < args.length) {
      const a = args[i]!;
      if (a.unknown) break;
      if (name === "timeout" && !a.text.startsWith("-") && /^[0-9.]+[smhd]?$/.test(a.text)) {
        i++;
        break;
      }
      if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a.text)) i++;
      else if (a.text.startsWith("-") && a.text.length > 1) {
        const flag = a.text.replace(/^-+/, "")[0] ?? "";
        const valued =
          !a.text.startsWith("--") && a.text.length === PAIR && (takes[name] ?? "").includes(flag);
        i += valued ? PAIR : 1;
      } else break;
    }
    const inner = args.slice(i);
    if (inner.length > 0) runCommand(inner, ctx);
    return;
  }
  if (name === "eval") {
    const joined = args.map((a) => a.text).join(" ");
    if (args.some((a) => a.unknown)) refuse("unparsed", "eval of text the policy cannot resolve");
    checkString(joined, o, state, ctx.depth + 1);
    return;
  }
  if (SHELLS.has(name)) {
    const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a.text));
    if (c >= 0) {
      const script = args[c + 1];
      if (script === undefined) return;
      if (script.unknown) refuse("unparsed", `${name} -c with a script the policy cannot resolve`);
      const saved = { base: state.base, baseKnown: state.baseKnown };
      checkString(script.text, o, state, ctx.depth + 1);
      Object.assign(state, saved); // a cd inside does not leave the child shell
    }
    return;
  }
  if (name === "cd" || name === "pushd") {
    const target = args.find((a) => !isOption(a));
    if (target === undefined) {
      if (o.home !== undefined) state.base = o.home;
      else state.baseKnown = false;
    } else if (target.unknown || target.cut !== undefined || target.text === "-")
      state.baseKnown = false;
    else {
      state.base = posix.resolve(state.base, target.text);
      state.baseKnown = true;
    }
    return;
  }
  if (name === "popd") {
    state.baseKnown = false;
    return;
  }
  if (o.denyNetwork) networkRule(name, args);
  if (!o.confineWrites) return;
  writeRule(name, args, ctx);
}

function networkRule(name: string, args: Word[]): void {
  const act = (what: string): never =>
    refuse("network", `${what} reaches the network, which this agent's policy does not allow`);
  const texts = args.map((a) => a.text);
  if (NETWORK_TOOLS.has(name)) act(name);
  if (name === "python" || name === "python3") {
    const i = texts.indexOf("-m");
    if (
      i >= 0 &&
      texts[i + 1] === "pip" &&
      ["install", "download", "wheel"].includes(texts[i + PAIR] ?? "")
    )
      act("python -m pip install");
  }
  if (
    name === "rsync" &&
    texts.some((t) => /^rsync:\/\/|^[^/\s]+:[^\s]*$|^[^/\s]+@[^\s]+:/.test(t) && !t.startsWith("-"))
  )
    act("rsync to a remote");
  if (name === "git") {
    const at = texts.findIndex((t) => GIT_REMOTE.has(t));
    const url = texts.slice(at + 1).some((t) => /^[a-z+]+:\/\/|^[\w.-]+@[\w.-]+:/.test(t));
    // a clone from a local path stays local; fetch, pull, push and ls-remote name a remote the text cannot resolve
    if (at >= 0 && (texts[at] !== "clone" || url)) act(`git ${texts[at]}`);
  }
  const sub = PKG_INSTALL[name];
  if (sub !== undefined) {
    const first = texts.find((t) => !t.startsWith("-"));
    if (sub[0] === "*" || (first !== undefined && sub.includes(first)))
      act(`${name} ${first ?? ""}`.trim());
  }
}

function writeRule(name: string, args: Word[], ctx: Ctx): void {
  const check = (w: Word, what: string) => writeTarget(w, what, ctx);
  const positional = (valued: string): Word[] => {
    const out: Word[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a.text === "--") {
        out.push(...args.slice(i + 1));
        break;
      }
      if (isOption(a)) {
        if (
          !a.text.startsWith("--") &&
          valued.includes(a.text[a.text.length - 1]!) &&
          a.text.length === PAIR
        )
          i++;
        continue;
      }
      out.push(a);
    }
    return out;
  };
  const targetDir = (): Word | undefined => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a.text === "-t" || a.text === "--target-directory") return args[i + 1];
      if (a.text.startsWith("--target-directory=")) return drop(a, "--target-directory=".length);
    }
    return undefined;
  };
  if (name === "dd") {
    for (const a of args) if (a.text.startsWith("of=")) check(drop(a, "of=".length), "dd of=");
    return;
  }
  if (name === "sed" || name === "perl" || name === "ruby") {
    const inplace = args.some(
      (a) =>
        /^-[A-Za-z]*i/.test(a.text) || a.text === "--in-place" || a.text.startsWith("--in-place="),
    );
    if (!inplace) return;
    const hasScriptOpt = args.some(
      (a) => /^-[A-Za-z]*[ef]$/.test(a.text) || a.text === "--expression" || a.text === "--file",
    );
    const pos = positional("ef");
    for (const w of hasScriptOpt || name !== "sed" ? pos : pos.slice(1)) check(w, `${name} -i`);
    return;
  }
  if (name === "find") {
    const paths: Word[] = [];
    for (const a of args) {
      if (a.text.startsWith("-") || a.text === "!" || a.text === "(") break;
      paths.push(a);
    }
    if (
      args.some(
        (a) =>
          a.text === "-delete" ||
          a.text === "-fprint" ||
          a.text === "-fprintf" ||
          a.text === "-fls",
      )
    )
      for (const p of paths.length > 0 ? paths : [{ text: ".", unknown: false }])
        check(p, "find -delete");
    for (let i = 0; i < args.length; i++) {
      if (["-exec", "-execdir", "-ok", "-okdir"].includes(args[i]!.text)) {
        let j = i + 1;
        const cmd: Word[] = [];
        while (j < args.length && args[j]!.text !== ";" && args[j]!.text !== "+")
          cmd.push(args[j++]!);
        // `{}` stands for something found under the starting paths, so it is checked as the first of them
        const start = paths[0] ?? { text: ".", unknown: false };
        if (cmd.length > 0)
          runCommand(
            cmd.map((w) => (w.text === "{}" ? start : w)),
            ctx,
          );
        i = j;
      }
    }
    return;
  }
  if (name === "tar") {
    const first = args[0]?.text ?? "";
    const modeText = first.startsWith("-") ? first.replace(/^-+/, "") : first;
    const flags =
      args
        .filter((a) => /^-[A-Za-z]/.test(a.text) && !a.text.startsWith("--"))
        .map((a) => a.text.slice(1))
        .join("") + (first.startsWith("-") ? "" : modeText);
    const extract =
      /x/.test(flags) || args.some((a) => a.text === "--extract" || a.text === "--get");
    const create =
      /[cru]/.test(flags) ||
      args.some((a) => a.text === "--create" || a.text === "--append" || a.text === "--update");
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if ((a.text === "-C" || a.text === "--directory") && extract && args[i + 1] !== undefined)
        check(args[i + 1]!, "tar -C");
      else if (a.text.startsWith("--directory=") && extract)
        check(drop(a, "--directory=".length), "tar --directory");
      else if (create && (a.text === "-f" || a.text === "--file") && args[i + 1] !== undefined)
        check(args[i + 1]!, "tar -f");
      else if (create && a.text.startsWith("--file="))
        check(drop(a, "--file=".length), "tar --file");
      else if (
        create &&
        /^-?[A-Za-z]*f$/.test(a.text) &&
        /^-?[a-zA-Z]+$/.test(a.text) &&
        args[i + 1] !== undefined &&
        a !== args[0]
      )
        check(args[i + 1]!, "tar -f");
      else if (
        create &&
        a === args[0] &&
        /f/.test(a.text) &&
        args[i + 1] !== undefined &&
        !args[i + 1]!.text.startsWith("-")
      )
        check(args[i + 1]!, "tar f");
      else if (extract && a === args[0] && /C/.test(a.text) && args[i + PAIR] !== undefined)
        check(args[i + PAIR]!, "tar C");
    }
    return;
  }
  if (name === "unzip") {
    for (let i = 0; i < args.length; i++)
      if (args[i]!.text === "-d" && args[i + 1] !== undefined) check(args[i + 1]!, "unzip -d");
    return;
  }
  if (name === "git") {
    const sub = args.findIndex((a) => ["clone", "init"].includes(a.text));
    if (sub >= 0) {
      const rest = args.slice(sub + 1).filter((a) => !isOption(a));
      const dest = args[sub]!.text === "clone" ? rest[1] : rest[0];
      if (dest !== undefined) check(dest, `git ${args[sub]!.text}`);
    }
    return;
  }
  const dir = targetDir();
  if (OWNER_FIRST.has(name)) {
    const rest = args.filter(
      (a) =>
        !(
          isOption(a) &&
          /^-[RfvcHLPh]+$|^--(recursive|silent|quiet|verbose|changes|dereference|no-dereference)$/.test(
            a.text,
          )
        ),
    );
    for (const w of rest.filter((a) => !a.text.startsWith("--reference")).slice(1)) check(w, name);
    return;
  }
  if (ALL_ARGS.has(name)) {
    let pos = positional(VALUE_OPTS[name] ?? "");
    if (name === "tee") pos = args.filter((a) => !isOption(a));
    if (name === "patch") pos = args.filter((a) => !isOption(a));
    if (name === "mv" && dir !== undefined) check(dir, "mv -t");
    for (const w of pos) check(w, name);
    return;
  }
  if (LAST_ARG.has(name)) {
    const pos = positional(VALUE_OPTS[name] ?? "");
    if (dir !== undefined) check(dir, `${name} -t`);
    else if (name === "install" && args.some((a) => a.text === "-d" || a.text === "--directory"))
      for (const w of pos) check(w, "install -d");
    else if (name === "zip") {
      if (pos[0] !== undefined) check(pos[0], "zip");
    } else if (pos.length >= PAIR) check(pos[pos.length - 1]!, name);
    else if (name === "ln" && pos.length === 1)
      check({ text: posix.basename(pos[0]!.text), unknown: pos[0]!.unknown }, "ln");
    return;
  }
}

/** The word without its first `n` characters (an option prefix such as `of=`). */
function drop(word: Word, n: number): Word {
  return {
    ...word,
    text: word.text.slice(n),
    ...(word.cut !== undefined ? { cut: Math.max(0, word.cut - n) } : {}),
  };
}

/** Refuses `word` as a write target unless it resolves inside the working directory or an allowed dir. */
function writeTarget(word: Word, what: string, ctx: Ctx): void {
  const { o, state } = ctx;
  const shown = word.text.replace(/\n/g, " ").slice(0, SHOWN_CHARS);
  const roots = [o.cwd, ...o.allowedDirs];
  let text = word.text;
  if (word.cut !== undefined) {
    const prefix = text.slice(0, word.cut);
    const slash = prefix.lastIndexOf("/");
    const rest = text.slice(slash + 1);
    if (rest.split("/").includes(".."))
      refuse(
        "writes",
        `${what} target "${shown}" has a ".." after a wildcard or variable, so the policy cannot tell where it ends`,
      );
    text = slash < 0 ? "" : prefix.slice(0, slash + 1);
    if (word.cut === 0 && word.unknown)
      refuse(
        "writes",
        `${what} target "${shown}" starts with a variable or expansion the policy cannot resolve, so it cannot tell whether it is inside the working directory`,
      );
  }
  if (SAFE_DEVICES.has(word.text) || /^\/dev\/fd\/\d+$/.test(word.text)) return;
  if (!text.startsWith("/")) {
    if (!state.baseKnown)
      refuse(
        "writes",
        `${what} target "${shown}" is relative, but the command changed directory to a place the policy cannot resolve`,
      );
  }
  const abs = posix.resolve(state.base, text === "" ? "." : text);
  if (!roots.some((r) => abs === r || abs.startsWith(r.endsWith("/") ? r : `${r}/`)))
    refuse(
      "writes",
      `${what} would write to ${abs}, outside the working directory and the temp dir`,
    );
}
