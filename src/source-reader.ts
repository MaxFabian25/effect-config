/** Splits a TypeScript or JavaScript file into tokens, for the checks that read code. */

export type Token =
  /** A name, and where it starts in the file. */
  | { readonly kind: "ident"; readonly value: string; readonly at: number }
  | { readonly kind: "string"; readonly value: string }
  /** A number, a regular expression or a whole tag. */
  | { readonly kind: "literal" }
  /** `=>`, `++` and `--` are one token. `${` opens a value in a template or a tag. */
  | { readonly kind: "punct"; readonly value: string };

/** In these files, `<` can open a tag. */
const JSX_FILE_RE = /\.(?:[cm]?js|[tj]sx)$/u;

/** A value follows these words, so a slash after them opens a regular expression. */
const VALUE_AFTER_WORD = new Set<string>([
  "return",
  "throw",
  "case",
  "default",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);
/** `}` is here because it ends a block. Nobody divides an object. */
const VALUE_AFTER_PUNCT = new Set<string>("({[,;:=?!&|^~+-*/%<>}");
/** A statement follows the brackets of these words. */
const CONTROL_WORDS = new Set<string>(["if", "while", "for", "with"]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    (c > 127 && !/\s/u.test(ch))
  );
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

/**
 * Splits a file into tokens. Templates and tags hold code that can hold templates and tags
 * again, so the functions below call each other. Text in a tag gives no token.
 */
export function readTokens(src: string, file: string): ReadonlyArray<Token> {
  const mayHoldTags = JSX_FILE_RE.test(file);
  const tokens: Array<Token> = [];
  /** Where a `<` turned out not to open a tag, so that no place is tried twice. */
  const notTags = new Set<number>();
  let i = src.startsWith("#!") ? src.search(/\n|$/u) : 0;
  /** Whether a value comes next. There, `/` opens a regular expression and `<` a tag. */
  let valueNext = true;
  let newLine = true;

  const push = (token: Token, valueFollows = false) => {
    tokens.push(token);
    valueNext = valueFollows;
    newLine = false;
  };

  /** Moves past blank space and comments. */
  const skipBlank = () => {
    while (i < src.length) {
      const ch = src.charAt(i);
      const next = src.charAt(i + 1);
      if (ch === "/" && (next === "/" || next === "*")) {
        const end =
          next === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2);
        const stop = end === -1 ? src.length : next === "/" ? end : end + 2;
        if (next === "*" && src.slice(i, stop).includes("\n")) newLine = true;
        i = stop;
      } else if (/\s/u.test(ch)) {
        if (ch === "\n" || ch === "\r") newLine = true;
        i += 1;
      } else {
        return;
      }
    }
  };

  const readString = () => {
    const quote = src.charAt(i);
    i += 1;
    let value = "";
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === quote) {
        i += 1;
        push({ kind: "string", value });
        return;
      }
      if (ch === "\n" || ch === "\r") return;
      if (ch !== "\\") {
        value += ch;
        i += 1;
        continue;
      }
      const escaped = src.charAt(i + 1);
      if (escaped === "\r" && src.charAt(i + 2) === "\n") i += 1;
      else if (escaped !== "\n" && escaped !== "\r") value += escaped;
      i += 2;
    }
  };

  /** Reads the code up to the `}` that closes a template's or a tag's bracket. */
  const readHole = (openLength: number): boolean => {
    i += openLength;
    push({ kind: "punct", value: "${" }, true);
    const closed = readCode("}");
    i += 1;
    push({ kind: "punct", value: ")" });
    return closed;
  };

  const readTemplate = () => {
    i += 1;
    let value = "";
    let isFixed = true;
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === "`") {
        i += 1;
        break;
      }
      if (ch === "$" && src.charAt(i + 1) === "{") {
        isFixed = false;
        readHole(2);
        continue;
      }
      value += ch === "\\" ? src.charAt(i + 1) : ch;
      i += ch === "\\" ? 2 : 1;
    }
    if (isFixed) push({ kind: "string", value });
  };

  /** Reads a regular expression. When its line ends first, the slash was a division. */
  const readRegex = (): boolean => {
    let inClass = false;
    for (let j = i + 1; j < src.length; j += 1) {
      const ch = src.charAt(j);
      if (ch === "\n" || ch === "\r") return false;
      if (ch === "\\") j += 1;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        i = j + 1;
        while (/[A-Za-z]/u.test(src.charAt(i))) i += 1;
        push({ kind: "literal" });
        return true;
      }
    }
    return false;
  };

  /** Reads the name of a tag or an attribute, such as `Menu.Item` or `aria-label`. */
  const readTagName = (): string => {
    const start = i;
    if (!isIdentStart(src.charAt(i))) return "";
    while (isIdentPart(src.charAt(i)) || /[-:.]/u.test(src.charAt(i))) i += 1;
    return src.slice(start, i);
  };

  const readAttributeValue = (): boolean => {
    const ch = src.charAt(i);
    if (ch === "{") return readHole(1);
    if (ch === "<") return readTag();
    const end = ch === '"' || ch === "'" ? src.indexOf(ch, i + 1) : -1;
    i = end + 1;
    return end !== -1;
  };

  /** Reads the rest of an opening tag after its name. */
  const readAttributes = (): "open" | "closed" | "not-a-tag" => {
    if (src.charAt(i) === "<") {
      i += 1;
      push({ kind: "punct", value: "<" }, true);
      if (!readCode(">")) return "not-a-tag";
      i += 1;
    }
    while (i < src.length) {
      skipBlank();
      const ch = src.charAt(i);
      if (ch === ">") {
        i += 1;
        return "open";
      }
      if (ch === "/") {
        i += 1;
        skipBlank();
        i += 1;
        return src.charAt(i - 1) === ">" ? "closed" : "not-a-tag";
      }
      if (ch === "{") {
        if (!readHole(1)) return "not-a-tag";
        continue;
      }
      if (readTagName() === "") return "not-a-tag";
      skipBlank();
      if (src.charAt(i) !== "=") continue;
      i += 1;
      skipBlank();
      if (!readAttributeValue()) return "not-a-tag";
    }
    return "not-a-tag";
  };

  /** Reads a tag with all that it holds, up to the closing tag of the same name. */
  const readElement = (): boolean => {
    i += 1;
    skipBlank();
    const name = readTagName();
    const opening = readAttributes();
    if (opening !== "open") return opening === "closed";
    while (i < src.length) {
      const ch = src.charAt(i);
      // Neither can stand in text, so this was no tag, but a type such as `<T>(a: T) => T`.
      if (ch === ">" || ch === "}") return false;
      if (ch === "{") {
        if (!readHole(1)) return false;
        continue;
      }
      if (ch !== "<") {
        i += 1;
        continue;
      }
      const child = i;
      i += 1;
      skipBlank();
      if (src.charAt(i) === "/") {
        i += 1;
        skipBlank();
        const closes = readTagName() === name;
        skipBlank();
        i += 1;
        return closes && src.charAt(i - 1) === ">";
      }
      i = child;
      if (!readTag()) return false;
    }
    return false;
  };

  /** Reads the tag at `i`. When there is none, the reader is back where it was. */
  const readTag = (): boolean => {
    if (notTags.has(i)) return false;
    const before = { i, newLine, count: tokens.length };
    if (readElement()) {
      push({ kind: "literal" });
      return true;
    }
    notTags.add(before.i);
    tokens.length = before.count;
    ({ i, newLine } = before);
    valueNext = true;
    return false;
  };

  const readWord = () => {
    const start = i;
    while (isIdentPart(src.charAt(i))) i += 1;
    const value = src.slice(start, i);
    const isMember = isMemberName(tokens, tokens.length);
    push(
      { kind: "ident", value, at: start },
      !isMember && VALUE_AFTER_WORD.has(value),
    );
  };

  /** Whether the bracket at the end of `tokens` belongs to `if (…)` or the like. */
  const opensControl = (): boolean => {
    const at = isIdent(tokens.at(-1), "await") ? -2 : -1;
    const word = tokens.at(at);
    return (
      word?.kind === "ident" &&
      CONTROL_WORDS.has(word.value) &&
      !isPunct(tokens.at(at - 1), ".")
    );
  };

  /**
   * Reads code up to the end of the file, or to the `end` that closes what was open before.
   * It stops in front of that `end`, and returns false when there is none.
   */
  const readCode = (end?: "}" | ">"): boolean => {
    const open = end === "}" ? "{" : "<";
    let depth = 0;
    const controls: Array<boolean> = [];
    for (;;) {
      skipBlank();
      if (i >= src.length) return false;
      const ch = src.charAt(i);
      const next = src.charAt(i + 1);
      if (ch === '"' || ch === "'") {
        readString();
        continue;
      }
      if (ch === "`") {
        readTemplate();
        continue;
      }
      if (ch === "/" && valueNext && readRegex()) continue;
      if (ch === "<" && valueNext && mayHoldTags && readTag()) continue;
      if (isIdentStart(ch)) {
        readWord();
        continue;
      }
      if (ch >= "0" && ch <= "9") {
        while (/[0-9A-Za-z_$.]/u.test(src.charAt(i))) i += 1;
        push({ kind: "literal" });
        continue;
      }
      if (ch === end) {
        if (depth === 0) return true;
        depth -= 1;
      } else if (ch === open) {
        depth += 1;
      }
      if (ch === "=" && next === ">") {
        push({ kind: "punct", value: "=>" }, true);
        i += 2;
        continue;
      }
      if ((ch === "+" || ch === "-") && next === ch) {
        push({ kind: "punct", value: `${ch}${next}` });
        i += 2;
        continue;
      }
      let valueFollows = VALUE_AFTER_PUNCT.has(ch);
      if (ch === "(") controls.push(opensControl());
      else if (ch === ")") valueFollows = controls.pop() ?? false;
      // Three dots spread a value, and one is in front of a name.
      else if (ch === ".") {
        valueFollows =
          isPunct(tokens.at(-1), ".") && isPunct(tokens.at(-2), ".");
      }
      // `a!` says that `a` isn't null, and `!a` negates it.
      else if (ch === "!") valueFollows = valueNext || newLine;
      push({ kind: "punct", value: ch }, valueFollows);
      i += 1;
    }
  };

  readCode();
  return tokens;
}

export const isIdent = (t: Token | undefined, v?: string): boolean =>
  t !== undefined && t.kind === "ident" && (v === undefined || t.value === v);
export const isPunct = (t: Token | undefined, v: string): boolean =>
  t !== undefined && t.kind === "punct" && t.value === v;
/** Whether the name at `idx` belongs to something else, as in `a.of` and `this.#in`. */
export const isMemberName = (
  tokens: ReadonlyArray<Token>,
  idx: number,
): boolean =>
  isPunct(tokens[idx - 1], "#") ||
  // Three dots spread a value.
  (isPunct(tokens[idx - 1], ".") && !isPunct(tokens[idx - 2], "."));
/** Whether a `)` closes what this token opens. */
export const opensBracket = (t: Token | undefined): boolean =>
  isPunct(t, "(") || isPunct(t, "${");
