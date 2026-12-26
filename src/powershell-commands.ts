/**
 * Splits a PowerShell script into the commands that it starts. A statement that
 * begins with a name is a command. One that begins with a quote, a variable or a
 * bracket is an expression, which starts a command only in its brackets, in a
 * block or after `=`.
 */
import { Command } from "./shell-commands.ts";

const COMMENT_RE = /<#[\s\S]*?(?:#>|$)|#[^\n]*/uy;
/** `& "a b.exe"` and `. ./setup.ps1` start what follows. */
const CALL_RE = /&(?!&)|\.(?=[\s"'$({])/uy;
const VARIABLE_RE = /\$(?:\{[^}]*\}?|[\w:?^$]*)/uy;
const NUMBER_RE =
  /(?:0x[\da-f]+|\.?\d[\d.]*)(?:[kmgtp]b|[dlnsuy])?(?![\w\\/])/iuy;
const NAME_RE = /[\w.:-]+/uy;
/** What a statement can begin with that starts no command. */
const EXPRESSION_RE = /[-+!@[\]:,=]/u;
const REDIRECTION_RE = /[1-6*]?>>?(?:&[12])?|</uy;
/** A statement follows these. */
const PREFIX_RE =
  /(?:else|do|try|finally|return|exit|throw|(?:begin|process|end)(?=\s*\{))(?![\w-])/iuy;
/** An expression or a name follows these, and then mostly a block. */
const CLAUSE_RE =
  /(?:if|elseif|while|until|for|foreach|switch|catch|trap|function|filter|param|class|enum|using|break|continue)(?![\w-])/iuy;

/** Whether a statement begins here, or a command or an expression goes on. */
type Mode = "start" | "command" | "expression";

function matchAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}

export function readPowerShell(script: string): ReadonlyArray<Command> {
  let at = 0;

  const readSingleQuoted = (end: string): string => {
    const found = script.indexOf(end, at);
    const stop = found === -1 ? script.length : found;
    const text = script.slice(at, stop);
    at = stop + end.length;
    return text;
  };

  const readDoubleQuoted = (end: string, groups: Array<Command>): string => {
    let text = "";
    while (at < script.length && !script.startsWith(end, at)) {
      if (script.startsWith("$(", at)) {
        text += readGroup(2, ")", groups);
        continue;
      }
      if (script[at] === "`") at += 1;
      text += script[at] ?? "";
      at += 1;
    }
    at += end.length;
    return text;
  };

  /** Reads the quoted text that starts at `at`, or returns undefined. */
  const readQuoted = (groups: Array<Command>): string | undefined => {
    const open = matchAt(/@["'][ \t]*\r?\n|["']/uy, script, at);
    if (open === "") return undefined;
    at += open.length;
    const isBlock = open.startsWith("@");
    // The closing `"@` can stand on the next line.
    if (isBlock) at -= 1;
    const quote = open.includes('"') ? '"' : "'";
    const end = isBlock ? `\n${quote}@` : quote;
    return quote === '"'
      ? readDoubleQuoted(end, groups)
      : readSingleQuoted(end);
  };

  /** Reads what stands in brackets. The word for it is one that nobody can tell. */
  const readGroup = (
    open: number,
    close: string,
    groups: Array<Command>,
    hasNames = false,
  ): string => {
    at += open;
    groups.push(Command.Group({ commands: readBlock(close, hasNames) }));
    return "$()";
  };

  /**
   * Reads statements to the end, or past the bracket that closes the block.
   * With `hasNames`, each begins with a key or a pattern, as in `@{ … }`.
   */
  const readBlock = (
    close: string | undefined,
    hasNames: boolean,
  ): ReadonlyArray<Command> => {
    const commands: Array<Command> = [];
    let mode: Mode = "start";
    let isName = hasNames;
    /** The keyword that the statement began with. */
    let clause = "";
    let words: Array<string> = [];
    let word: string | undefined;
    let isTarget = false;
    /** Before the bracket stands a name, as in `$a.Contains( … )`. */
    let isNamed = false;
    /** After a comma, the command goes on in the next line. */
    let isListed = false;

    const add = (text: string): void => {
      if (mode === "start") mode = "expression";
      if (mode === "command") word = (word ?? "") + text;
      isListed = false;
    };
    const endWord = (): void => {
      if (word === undefined) return;
      if (!isTarget) words.push(word);
      isTarget = false;
      word = undefined;
    };
    const endStatement = (): void => {
      endWord();
      if (words.length > 0) commands.push(Command.Words({ words }));
      words = [];
      mode = "start";
      clause = "";
      isTarget = false;
      isListed = false;
    };

    /** Goes past a keyword, a number, a name or `&`, and tells what comes next. */
    const readStart = (): Mode => {
      const call = matchAt(CALL_RE, script, at);
      at += call.length;
      if (call !== "") return "command";
      const plain =
        matchAt(NUMBER_RE, script, at) ||
        (isName ? matchAt(NAME_RE, script, at) : "");
      at += plain.length;
      if (plain !== "") return "expression";
      const prefix = matchAt(PREFIX_RE, script, at);
      const keyword = matchAt(CLAUSE_RE, script, at);
      at += prefix.length + keyword.length;
      if (prefix !== "") return "start";
      clause = keyword.toLowerCase();
      return keyword !== "" || EXPRESSION_RE.test(script[at] ?? "")
        ? "expression"
        : "command";
    };

    while (at < script.length) {
      const char = script[at] ?? "";
      if (char !== "(") isNamed = false;
      const comment = word === undefined ? matchAt(COMMENT_RE, script, at) : "";
      if (comment !== "") {
        at += comment.length;
        continue;
      }
      const gap =
        matchAt(isListed ? /\s+/uy : /(?:[^\S\n]|`\r?\n)+/uy, script, at) ||
        // The block of an `if` can stand on the next line.
        (clause === "" ? "" : matchAt(/\s+(?=\{)/uy, script, at));
      if (gap !== "") {
        at += gap.length;
        endWord();
        continue;
      }
      const quoted = readQuoted(commands);
      if (quoted !== undefined) {
        add(quoted);
      } else if (char === close) {
        at += 1;
        break;
      } else if (script.startsWith("$(", at) || script.startsWith("@(", at)) {
        add(readGroup(2, ")", commands));
      } else if (script.startsWith("@{", at)) {
        add(readGroup(2, "}", commands, true));
      } else if (char === "(") {
        // A method or an attribute takes values, and `param( … )` ends a statement.
        const isCall = mode === "expression" && isNamed;
        add(readGroup(1, ")", commands, isCall));
        if (clause === "param") endStatement();
      } else if (char === "{") {
        endWord();
        readGroup(1, "}", commands, /^(?:switch|enum)$/u.test(clause));
        // Another statement can follow the block in the same line.
        if (clause !== "" || hasNames) {
          endStatement();
          isName = hasNames;
        }
      } else if (char === "$") {
        const variable = matchAt(VARIABLE_RE, script, at);
        add(variable);
        at += variable.length;
      } else if (
        /[\n;|)}]/u.test(char) ||
        (char === "&" && (mode !== "start" || script[at + 1] === "&"))
      ) {
        at += script.startsWith("&&", at) ? 2 : 1;
        // After `|` or `=`, the statement goes on in the next line.
        if (char !== "\n" || mode !== "start") {
          isName = hasNames && char !== "|";
        }
        endStatement();
      } else if (mode === "start") {
        mode = readStart();
      } else if (mode === "expression") {
        const name = matchAt(NAME_RE, script, at);
        at += name.length || 1;
        isNamed = script[at] === "(" && /^[^-]/u.test(name);
        // `foreach ($line in cargo metadata)` and `$out = cargo test`.
        if (/^in$/iu.test(name) || char === "=") {
          mode = "start";
          isName = false;
        }
      } else {
        const redirection =
          word === undefined || char === ">"
            ? matchAt(REDIRECTION_RE, script, at)
            : "";
        if (redirection !== "") {
          endWord();
          at += redirection.length;
          isTarget = !redirection.includes("&");
          continue;
        }
        if (char === "`") at += 1;
        add(script[at] ?? "");
        isListed = char === ",";
        at += 1;
      }
    }
    endStatement();
    return commands;
  };

  return readBlock(undefined, false);
}
