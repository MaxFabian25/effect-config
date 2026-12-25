/**
 * Splits a shell script into the commands that it starts. Quoted text, comments,
 * heredocs, redirections, `case` patterns and arrays are not commands.
 */
import { Data } from "effect";

export type Command = Data.TaggedEnum<{
  Words: { readonly words: ReadonlyArray<string> };
  /** `( … )` and `$( … )`, whose `cd` ends with them. */
  Group: { readonly commands: ReadonlyArray<Command> };
}>;
export const Command = Data.taggedEnum<Command>();

/** Where a quoted text that starts at `start` ends. */
function endOfQuote(text: string, start: number): number {
  const quote = text[start];
  let at = start + 1;
  while (at < text.length && text[at] !== quote) {
    at += text[at] === "\\" && quote !== "'" ? 2 : 1;
  }
  return Math.min(at, text.length);
}

interface Heredoc {
  readonly end: string;
  readonly hasTabs: boolean;
}

const HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/uy;
const REDIRECTION_RE = /&?[<>]+[&|]?/uy;

/** The heredoc that starts at `at`, and where its first line goes on. */
function readHeredoc(
  text: string,
  at: number,
): { readonly heredoc: Heredoc; readonly next: number } | undefined {
  if (!text.startsWith("<<", at) || text.startsWith("<<<", at))
    return undefined;
  HEREDOC_RE.lastIndex = at;
  const match = HEREDOC_RE.exec(text);
  const end = match?.[2] ?? match?.[3] ?? match?.[4];
  return match === null || end === undefined
    ? undefined
    : {
        heredoc: { end, hasTabs: match[1] === "-" },
        next: HEREDOC_RE.lastIndex,
      };
}

/** Where the line after these heredocs starts. */
function skipHeredocs(
  text: string,
  start: number,
  heredocs: ReadonlyArray<Heredoc>,
): number {
  let at = start;
  for (const { end, hasTabs } of heredocs) {
    while (at < text.length) {
      const newline = text.indexOf("\n", at);
      const stop = newline === -1 ? text.length : newline;
      const line = text.slice(at, stop).replace(/\r$/u, "");
      at = stop + 1;
      if ((hasTabs ? line.replace(/^\t+/u, "") : line) === end) break;
    }
  }
  return at;
}

/** Where the bracket that opens at `start` closes. */
function endOfGroup(text: string, start: number): number {
  const open = text[start];
  const close = open === "(" ? ")" : "}";
  // In `(( … ))`, `<<` shifts a number.
  const hasHeredocs = open === "(" && text[start + 1] !== "(";
  const heredocs: Array<Heredoc> = [];
  let depth = 0;
  let at = start;
  while (at < text.length) {
    const char = text[at] ?? "";
    const opened = hasHeredocs ? readHeredoc(text, at) : undefined;
    if (opened !== undefined) {
      heredocs.push(opened.heredoc);
      at = opened.next;
      continue;
    }
    if (char === "\n" && heredocs.length > 0) {
      at = skipHeredocs(text, at + 1, heredocs.splice(0));
      continue;
    }
    if (char === "\\") {
      at += 1;
    } else if (char === "'" || char === '"' || char === "`") {
      at = endOfQuote(text, at);
    } else if (char === "#" && /\s/u.test(text[at - 1] ?? "")) {
      const end = text.indexOf("\n", at);
      if (end === -1) return text.length;
      at = end;
    } else if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) return at;
    }
    at += 1;
  }
  return text.length;
}

export function readCommands(script: string): ReadonlyArray<Command> {
  const commands: Array<Command> = [];
  const heredocs: Array<Heredoc> = [];
  let words: Array<string> = [];
  let word: string | undefined;
  let isTarget = false;
  /** Where the commands begin that a `case` pattern could turn out to be. */
  let patternStart = 0;
  let at = 0;

  const endWord = () => {
    if (word === undefined) return;
    if (!isTarget) words.push(word);
    isTarget = false;
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    isTarget = false;
    if (words.length > 0) commands.push(Command.Words({ words }));
    words = [];
  };
  const addGroup = (text: string) => {
    commands.push(Command.Group({ commands: readCommands(text) }));
  };
  /** Reads `$( … )`, `${ … }` or `` ` … ` `` and leaves the text in the word. */
  const readSubstitution = (): boolean => {
    const next = script[at + 1];
    const isTick = script[at] === "`";
    if (!isTick && next !== "(" && next !== "{") return false;
    const start = isTick ? at : at + 1;
    const end = isTick ? endOfQuote(script, at) : endOfGroup(script, start);
    const inner = script.slice(start + 1, end);
    if (isTick || (next === "(" && !inner.startsWith("("))) addGroup(inner);
    word = (word ?? "") + script.slice(at, end + 1);
    at = end + 1;
    return true;
  };

  while (at < script.length) {
    const char = script[at] ?? "";
    if (char === "\\") {
      const next = script[at + 1] ?? "";
      const isContinued = next === "\n" || script.startsWith("\r\n", at + 1);
      if (!isContinued) word = (word ?? "") + next;
      at += isContinued && next === "\r" ? 3 : 2;
    } else if (char === "'") {
      const end = endOfQuote(script, at);
      word = (word ?? "") + script.slice(at + 1, end);
      at = end + 1;
    } else if (char === '"') {
      word ??= "";
      at += 1;
      while (at < script.length && script[at] !== '"') {
        const inner = script[at] ?? "";
        if ((inner === "$" || inner === "`") && readSubstitution()) continue;
        if (inner === "\\") at += 1;
        word += script[at] ?? "";
        at += 1;
      }
      at += 1;
    } else if ((char === "$" || char === "`") && readSubstitution()) {
      continue;
    } else if (char === "#" && word === undefined) {
      const end = script.indexOf("\n", at);
      at = end === -1 ? script.length : end;
    } else if (char === "\n") {
      endCommand();
      patternStart = commands.length;
      at = skipHeredocs(script, at + 1, heredocs.splice(0));
    } else if (/\s/u.test(char)) {
      endWord();
      at += 1;
    } else if (char === "<" || char === ">" || script.startsWith("&>", at)) {
      // The number before it names a stream.
      if (word !== undefined && /^\d+$/u.test(word)) word = undefined;
      endWord();
      const opened = readHeredoc(script, at);
      if (opened !== undefined) {
        heredocs.push(opened.heredoc);
        at = opened.next;
      } else {
        REDIRECTION_RE.lastIndex = at;
        at += REDIRECTION_RE.exec(script)?.[0].length ?? 1;
        // `<( … )` starts commands of its own.
        isTarget = script[at] !== "(";
      }
    } else if (char === ";" || char === "&" || char === "|") {
      endCommand();
      if (script.startsWith(";;", at)) {
        patternStart = commands.length;
        at += 1;
      }
      at += 1;
    } else if (char === "(") {
      const end = endOfGroup(script, at);
      const inner = script.slice(at + 1, end);
      if (word?.endsWith("=") === true) {
        // An array.
        word += "()";
      } else if (inner.trim() === "" && words.length + (word ? 1 : 0) > 0) {
        // The name of a function.
        word = undefined;
        words = [];
      } else {
        endWord();
        addGroup(inner);
      }
      at = end + 1;
    } else if (char === ")") {
      // Only the pattern of a `case` closes a bracket that nothing opened.
      word = undefined;
      words = [];
      commands.length = Math.min(commands.length, patternStart);
      at += 1;
    } else {
      word = (word ?? "") + char;
      at += 1;
    }
  }
  endCommand();
  return commands;
}
