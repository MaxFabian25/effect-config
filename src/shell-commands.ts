/**
 * Splits a shell script into the commands that it starts. Quoted text, comments,
 * heredocs, redirections, tests, `case` patterns and arrays are not commands.
 */
import { Data } from "effect";

export type Command = Data.TaggedEnum<{
  Words: { readonly words: ReadonlyArray<string> };
  /** `( … )` and `$( … )`, whose `cd` ends with them. */
  Group: { readonly commands: ReadonlyArray<Command> };
}>;
export const Command = Data.taggedEnum<Command>();

export type Shell = "posix" | "powershell" | "cmd";

/** Words that can stand before a command. */
export const KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "try",
  "finally",
  "!",
  "{",
  "}",
]);

const ESCAPES = { posix: "\\", powershell: "`", cmd: "^" } as const;

interface Heredoc {
  readonly end: string;
  readonly hasTabs: boolean;
}

const HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/uy;
const REDIRECTION_RE = /&?[<>]+[&|]?/uy;
/** PowerShell's text over several lines. */
const HERE_STRING_RE = /@(["'])[ \t]*\r?\n[\s\S]*?\n\1@/uy;
const COMMENT_RES = {
  posix: /#[^\n]*/uy,
  powershell: /<#[\s\S]*?(?:#>|$)|#[^\n]*/uy,
  cmd: /@?(?:rem\b|::)[^\n]*/iuy,
} as const;
/** The escapes in `$'…'` that split words. */
const SPACE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
const BLANK_RE = /(?:\s|#.*)*/uy;
/** In `"${name:-…}"`, a single quote is plain text. */
const FALLBACK_RE = /\{!?\w+(?:\[[^\]]*\])?:?[-+=?]/uy;

function matchAt(
  pattern: RegExp,
  text: string,
  at: number,
): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

export function readCommands(
  script: string,
  shell: Shell = "posix",
): ReadonlyArray<Command> {
  const isPosix = shell === "posix";
  const escape = ESCAPES[shell];
  let at = 0;
  /** Those whose text starts on the next line. */
  let heredocs: Array<Heredoc> = [];

  const skipHeredocs = (): void => {
    for (const { end, hasTabs } of heredocs) {
      while (at < script.length) {
        const newline = script.indexOf("\n", at);
        const stop = newline === -1 ? script.length : newline;
        const line = script.slice(at, stop).replace(/\r$/u, "");
        at = stop + 1;
        if ((hasTabs ? line.replace(/^\t+/u, "") : line) === end) break;
      }
    }
    heredocs = [];
  };

  const readSingleQuoted = (): string => {
    const end = script.indexOf("'", at + 1);
    const stop = end === -1 ? script.length : end;
    const text = script.slice(at + 1, stop);
    at = stop + 1;
    return text;
  };

  /** Reads Bash's `$'…'`, in which a backslash escapes a quote. */
  const readEscapedQuoted = (): string => {
    let text = "";
    at += 2;
    while (at < script.length && script[at] !== "'") {
      const isEscaped = script[at] === "\\";
      if (isEscaped) at += 1;
      const char = script[at] ?? "";
      text += (isEscaped ? SPACE_ESCAPES.get(char) : undefined) ?? char;
      at += 1;
    }
    at += 1;
    return text;
  };

  const readDoubleQuoted = (groups: Array<Command>): string => {
    let text = "";
    at += 1;
    while (at < script.length && script[at] !== '"') {
      const inner = readSubstitution(groups, true);
      if (inner !== undefined) {
        text += inner;
        continue;
      }
      // Between quotes, the `^` of cmd is plain text.
      if (script[at] === escape && shell !== "cmd") at += 1;
      text += script[at] ?? "";
      at += 1;
    }
    at += 1;
    return text;
  };

  /** Reads the quoted text that starts at `at`, or returns undefined. */
  const readQuoted = (groups: Array<Command>): string | undefined => {
    if (isPosix && script.startsWith("$'", at)) return readEscapedQuoted();
    if (isPosix && script.startsWith('$"', at)) at += 1;
    if (script[at] === '"') return readDoubleQuoted(groups);
    return script[at] === "'" && shell !== "cmd"
      ? readSingleQuoted()
      : undefined;
  };

  /** Goes past the bracket that closes the one at `at`. What is between is no command. */
  const skipBrackets = (
    groups: Array<Command>,
    close: string,
    isQuoted: boolean,
  ): void => {
    const open = script[at];
    const hasPlainQuotes =
      isQuoted && matchAt(FALLBACK_RE, script, at) !== null;
    let depth = 0;
    while (at < script.length) {
      const char = script[at];
      if (char === escape) at += 2;
      else if (hasPlainQuotes && char === '"') readDoubleQuoted(groups);
      else if (!hasPlainQuotes && readQuoted(groups) !== undefined) continue;
      else if (readSubstitution(groups, isQuoted) === undefined) {
        at += 1;
        if (char === open) depth += 1;
        if (char === close) depth -= 1;
        if (depth === 0) return;
      }
    }
  };

  /** Reads `$( … )`, `${ … }` or `` ` … ` `` and returns its source. */
  const readSubstitution = (
    groups: Array<Command>,
    isQuoted: boolean,
  ): string | undefined => {
    const start = at;
    if (isPosix && script[at] === "`") {
      at += 1;
      while (at < script.length && script[at] !== "`") {
        at += script[at] === "\\" ? 2 : 1;
      }
      const inner = script.slice(start + 1, at).replaceAll("\\`", "`");
      groups.push(Command.Group({ commands: readCommands(inner) }));
      at += 1;
    } else if (isPosix && script.startsWith("$((", at)) {
      at += 1;
      skipBrackets(groups, ")", false);
    } else if (script.startsWith("$(", at)) {
      at += 2;
      groups.push(Command.Group({ commands: readList(true) }));
    } else if (script.startsWith("${", at)) {
      at += 1;
      skipBrackets(groups, "}", isQuoted);
    } else {
      return undefined;
    }
    return script.slice(start, at);
  };

  /** Goes past the pattern of a `case`, or returns false after its `esac`. */
  const skipPattern = (groups: Array<Command>): boolean => {
    at += matchAt(BLANK_RE, script, at)?.[0].length ?? 0;
    if (/^esac\b/u.test(script.slice(at, at + 5))) {
      at += 4;
      return false;
    }
    if (script[at] === "(") at += 1;
    while (at < script.length && script[at] !== ")") {
      const char = script[at];
      if (char === "\\") at += 2;
      else if (readQuoted(groups) !== undefined) continue;
      else if (char === "(") skipBrackets(groups, ")", false);
      else if (readSubstitution(groups, false) === undefined) at += 1;
    }
    at += 1;
    return true;
  };

  /** Reads commands to the end, or past the `)` that closes the group. */
  const readList = (isGroup: boolean): ReadonlyArray<Command> => {
    const commands: Array<Command> = [];
    let words: Array<string> = [];
    let word: string | undefined;
    let isTarget = false;
    /** Inside `[[ … ]]`. */
    let isTest = false;
    /** How many `case` are open. */
    let cases = 0;

    const add = (text: string): void => {
      word = (word ?? "") + text;
    };
    const endWord = (): void => {
      const ended = word;
      word = undefined;
      if (ended === undefined) return;
      if (isTarget) {
        isTarget = false;
        return;
      }
      const start = words.findIndex((item) => !KEYWORDS.has(item));
      if (start === -1 && isPosix && ended === "[[") {
        isTest = script.includes("]]", at);
      } else if (start === -1 && ended === "esac" && cases > 0) {
        cases -= 1;
        return;
      }
      words.push(ended);
      if (
        isPosix &&
        ended === "in" &&
        words[start] === "case" &&
        words.length === start + 3
      ) {
        words = [];
        if (skipPattern(commands)) cases += 1;
      }
    };
    const endCommand = (): void => {
      endWord();
      isTarget = false;
      if (words.length > 0) commands.push(Command.Words({ words }));
      words = [];
    };

    const readRedirection = (): void => {
      // The number before it names a stream.
      if (word !== undefined && /^\d+$/u.test(word)) word = undefined;
      endWord();
      const heredoc = isPosix ? matchAt(HEREDOC_RE, script, at) : null;
      const end = heredoc?.[2] ?? heredoc?.[3] ?? heredoc?.[4];
      if (heredoc !== null && end !== undefined) {
        heredocs.push({ end, hasTabs: heredoc[1] === "-" });
        at += heredoc[0].length;
      } else {
        at += matchAt(REDIRECTION_RE, script, at)?.[0].length ?? 1;
        // `<( … )` starts commands of its own.
        isTarget = script[at] !== "(";
      }
    };
    const readBracket = (): void => {
      const before = word ?? "";
      if (isPosix && before.endsWith("=")) {
        // An array. Only a substitution in it starts a command.
        at += 1;
        commands.push(...readList(true).filter(Command.$is("Group")));
      } else if (
        isPosix &&
        (script[at + 1] === "(" ||
          /[@?*+]$/u.test(before) ||
          (before === "!" && words.some((item) => !KEYWORDS.has(item))))
      ) {
        // `(( … ))` counts, and `@( … )` is a pattern.
        skipBrackets(commands, ")", false);
        add("()");
      } else {
        endWord();
        at += 1;
        const isFunction =
          words.length > 0 && matchAt(/\s*\)/uy, script, at) !== null;
        const group = readList(true);
        if (isFunction) words = [];
        else commands.push(Command.Group({ commands: group }));
      }
    };

    while (at < script.length) {
      // A quoted `"]]"` ends no test.
      if (isTest && word === "]]" && script.startsWith("]]", at - 2)) {
        endWord();
        isTest = false;
      }
      const canComment =
        word === undefined && (shell !== "cmd" || words.length === 0);
      const comment = canComment
        ? matchAt(COMMENT_RES[shell], script, at)
        : null;
      if (comment !== null) {
        at += comment[0].length;
        continue;
      }
      const hereString =
        shell === "powershell" ? matchAt(HERE_STRING_RE, script, at) : null;
      if (hereString !== null) {
        add(hereString[0]);
        at += hereString[0].length;
        continue;
      }
      const quoted = readQuoted(commands);
      if (quoted !== undefined) {
        add(quoted);
        continue;
      }
      const char = script[at] ?? "";
      if (char === escape) {
        const next = script[at + 1] ?? "";
        const isContinued = next === "\n" || script.startsWith("\r\n", at + 1);
        if (!isContinued) add(next);
        at += isContinued && next === "\r" ? 3 : 2;
      } else if (char === "\n" && !isTest) {
        at += 1;
        // The next line can hold the first pattern of a `case`.
        skipHeredocs();
        endCommand();
      } else if (/\s/u.test(char)) {
        at += 1;
        endWord();
      } else if (char === "$" || char === "`") {
        const inner = readSubstitution(commands, false);
        add(inner ?? char);
        if (inner === undefined) at += 1;
      } else if (isTest) {
        add(char);
        at += 1;
      } else if (char === "<" || char === ">" || script.startsWith("&>", at)) {
        readRedirection();
      } else if (char === ";" || char === "&" || char === "|") {
        endCommand();
        const sign = matchAt(/;;&|;[;&]/uy, script, at)?.[0] ?? char;
        at += sign.length;
        if (cases > 0 && sign !== char && !skipPattern(commands)) cases -= 1;
      } else if (char === "(") {
        readBracket();
      } else if (char === ")") {
        at += 1;
        if (isGroup) break;
        endCommand();
      } else {
        add(char);
        at += 1;
      }
    }
    endCommand();
    return commands;
  };

  return readList(false);
}
