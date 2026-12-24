/** Finds the imports of a TypeScript or JavaScript file by reading its tokens. */

export type ImportKind =
  | "import-statement"
  | "import-type"
  | "dynamic-import"
  | "export-from"
  | "export-type"
  | "require-call"
  | "unknown-form";

export interface ExtractedImport {
  readonly specifier: string;
  readonly kind: ImportKind;
}

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  /** A number, a regular expression or a whole tag. */
  | { readonly kind: "literal" }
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

function stripShebang(src: string): string {
  if (!src.startsWith("#!")) return src;
  const nl = src.indexOf("\n");
  return nl === -1 ? "" : src.slice(nl + 1);
}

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
function tokenizeTs(src: string, mayHoldTags: boolean): ReadonlyArray<Token> {
  const tokens: Array<Token> = [];
  /** Where a `<` turned out not to open a tag, so that no place is tried twice. */
  const notTags = new Set<number>();
  let i = 0;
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
    const prev = tokens.at(-1);
    // `a.of` and `this.#in` are names. Three dots spread a value.
    const isMember =
      isPunct(prev, "#") ||
      (isPunct(prev, ".") && !isPunct(tokens.at(-2), "."));
    push({ kind: "ident", value }, !isMember && VALUE_AFTER_WORD.has(value));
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
      if (ch === end && !(ch === ">" && isPunct(tokens.at(-1), "="))) {
        if (depth === 0) return true;
        depth -= 1;
      } else if (ch === open) {
        depth += 1;
      }
      if ((ch === "+" || ch === "-") && next === ch) {
        push({ kind: "punct", value: `${ch}${next}` });
        i += 2;
        continue;
      }
      let valueFollows = VALUE_AFTER_PUNCT.has(ch);
      if (ch === "(") controls.push(opensControl());
      else if (ch === ")") valueFollows = controls.pop() ?? false;
      // `a!` says that `a` isn't null, and `!a` negates it.
      else if (ch === "!") valueFollows = valueNext || newLine;
      push({ kind: "punct", value: ch }, valueFollows);
      i += 1;
    }
  };

  readCode();
  return tokens;
}

const isIdent = (t: Token | undefined, v?: string): boolean =>
  t !== undefined && t.kind === "ident" && (v === undefined || t.value === v);
const isPunct = (t: Token | undefined, v: string): boolean =>
  t !== undefined && t.kind === "punct" && t.value === v;

function parseNamedSpecifiers(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
): { readonly next: number; readonly allTypeOnly: boolean } | undefined {
  if (!isPunct(tokens[openIdx], "{")) return undefined;
  let j = openIdx + 1;
  let specifierCount = 0;
  let typeOnlyCount = 0;

  while (j < tokens.length) {
    const tok = tokens[j];
    if (isPunct(tok, "}")) {
      return {
        next: j + 1,
        allTypeOnly: specifierCount > 0 && specifierCount === typeOnlyCount,
      };
    }
    if (isPunct(tok, ",")) {
      j += 1;
      continue;
    }
    let isInlineType = false;
    // `type as a` renames a value called `type`. `type as` and `type as as a` import a type called `as`.
    if (
      isIdent(tok, "type") &&
      (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string") &&
      (!isIdent(tokens[j + 1], "as") ||
        tokens[j + 2]?.kind === "punct" ||
        (isIdent(tokens[j + 2], "as") && tokens[j + 3]?.kind !== "punct"))
    ) {
      isInlineType = true;
      j += 1;
    }
    const nameTok = tokens[j];
    if (nameTok?.kind !== "ident" && nameTok?.kind !== "string") {
      return undefined;
    }
    j += 1;
    if (isIdent(tokens[j], "as")) {
      const aliasTok = tokens[j + 1];
      if (aliasTok?.kind !== "ident" && aliasTok?.kind !== "string") {
        return undefined;
      }
      j += 2;
    }
    specifierCount += 1;
    if (isInlineType) typeOnlyCount += 1;
  }
  return undefined;
}

export function isRuntimeKind(kind: ImportKind): boolean {
  return kind !== "import-type" && kind !== "export-type";
}

/** When one file imports a module twice, the kind that says more about it wins. */
function kindRank(kind: ImportKind): number {
  if (!isRuntimeKind(kind)) return 0;
  return kind === "unknown-form" ? 1 : 2;
}

/** Where the bracket closes that is open at `start`. */
function closingBracket(tokens: ReadonlyArray<Token>, start: number): number {
  let depth = 0;
  let j = start;
  for (; j < tokens.length; j += 1) {
    if (isPunct(tokens[j], "(") || isPunct(tokens[j], "${")) depth += 1;
    else if (isPunct(tokens[j], ")")) {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return j;
}

/**
 * The path that a call names whose `(` is at `openIdx`. A path that goes on after its
 * first string, such as `"./a/" + name`, is computed.
 */
function fixedPath(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
): string | undefined {
  let j = openIdx;
  while (isPunct(tokens[j], "(")) j += 1;
  const arg = tokens[j];
  if (j === openIdx || arg?.kind !== "string") return undefined;
  const isCast = (tok: Token | undefined) =>
    isIdent(tok, "as") || isIdent(tok, "satisfies");
  // Each bracket inside the call's own one has to close right after the path too.
  for (let inner = j - openIdx - 1; inner > 0; inner -= 1) {
    j += 1;
    if (isCast(tokens[j])) j = closingBracket(tokens, j);
    if (!isPunct(tokens[j], ")")) return undefined;
  }
  const next = tokens[j + 1];
  const ends = isPunct(next, ")") || isPunct(next, ",") || isCast(next);
  return ends ? arg.value : undefined;
}

/**
 * The module that the statement names whose `import` or `export` is at `start`. Only
 * names, lists and `*` can stand between that word and `from "module"`.
 */
function unknownFormSpecifier(
  tokens: ReadonlyArray<Token>,
  start: number,
): string | undefined {
  for (let j = start + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    const next = tokens[j + 1];
    if (isIdent(tok, "from") && next?.kind === "string") return next.value;
    if (isIdent(tok, "import") || isIdent(tok, "export")) return undefined;
    if (tok?.kind === "ident") continue;
    if (tok?.kind !== "punct" || !"{},*".includes(tok.value)) return undefined;
  }
  return undefined;
}

export function extractModuleImports(
  src: string,
  relPath: string,
): ReadonlyArray<ExtractedImport> {
  const tokens = tokenizeTs(stripShebang(src), JSX_FILE_RE.test(relPath));
  const bySpecifier = new Map<string, ImportKind>();

  const add = (specifier: string, kind: ImportKind) => {
    const prev = bySpecifier.get(specifier);
    if (prev === undefined) {
      bySpecifier.set(specifier, kind);
      return;
    }
    if (kindRank(kind) > kindRank(prev)) {
      bySpecifier.set(specifier, kind);
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    // A name after one dot belongs to something else. Three dots spread a value.
    if (isPunct(tokens[i - 1], ".") && !isPunct(tokens[i - 2], ".")) continue;

    if (isIdent(tok, "require")) {
      const optional =
        isPunct(tokens[i + 1], "?") && isPunct(tokens[i + 2], ".");
      const specifier = fixedPath(tokens, i + (optional ? 3 : 1));
      if (specifier !== undefined) add(specifier, "require-call");
      continue;
    }

    if (isIdent(tok, "import")) {
      const nxt = tokens[i + 1];
      if (isPunct(nxt, "(")) {
        const specifier = fixedPath(tokens, i + 1);
        if (specifier !== undefined) add(specifier, "dynamic-import");
        continue;
      }
      if (nxt?.kind === "string") {
        add(nxt.value, "import-statement");
        continue;
      }
      // `import.defer("./a")`
      if (isPunct(nxt, ".")) {
        const specifier = fixedPath(tokens, i + 3);
        const known =
          isIdent(tokens[i + 2], "defer") || isIdent(tokens[i + 2], "source");
        if (specifier !== undefined) {
          add(specifier, known ? "dynamic-import" : "unknown-form");
        }
        continue;
      }
      let j = i + 1;
      let statementTypeOnly = false;
      if (
        (isIdent(tokens[j], "defer") && isPunct(tokens[j + 1], "*")) ||
        (isIdent(tokens[j], "source") &&
          isIdent(tokens[j + 1]) &&
          isIdent(tokens[j + 2], "from"))
      ) {
        j += 1;
      } else if (
        isIdent(tokens[j], "type") &&
        (isPunct(tokens[j + 1], "{") ||
          isPunct(tokens[j + 1], "*") ||
          (isIdent(tokens[j + 1]) &&
            (!isIdent(tokens[j + 1], "from") ||
              isIdent(tokens[j + 2], "from"))))
      ) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (
        isPunct(tokens[j], "*") &&
        isIdent(tokens[j + 1], "as") &&
        isIdent(tokens[j + 2])
      ) {
        j += 3;
        ok = true;
      } else if (isPunct(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      } else if (isIdent(tokens[j])) {
        j += 1;
        ok = true;
        if (isPunct(tokens[j], ",")) {
          j += 1;
          if (
            isPunct(tokens[j], "*") &&
            isIdent(tokens[j + 1], "as") &&
            isIdent(tokens[j + 2])
          ) {
            j += 3;
          } else if (isPunct(tokens[j], "{")) {
            const parsed = parseNamedSpecifiers(tokens, j);
            if (parsed !== undefined) {
              j = parsed.next;
            } else {
              ok = false;
            }
          } else {
            ok = false;
          }
        }
      }
      const specTok = tokens[j + 1];
      if (ok && isIdent(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "import-type" : "import-statement");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i);
      if (unknown !== undefined) add(unknown, "unknown-form");
      continue;
    }

    if (isIdent(tok, "export")) {
      let j = i + 1;
      let statementTypeOnly = false;
      if (
        isIdent(tokens[j], "type") &&
        (isPunct(tokens[j + 1], "*") || isPunct(tokens[j + 1], "{"))
      ) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct(tokens[j], "*")) {
        j += 1;
        if (
          isIdent(tokens[j], "as") &&
          (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string")
        ) {
          j += 2;
        }
        ok = true;
      } else if (isPunct(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      }
      const specTok = tokens[j + 1];
      if (ok && isIdent(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "export-type" : "export-from");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i);
      if (unknown !== undefined) add(unknown, "unknown-form");
    }
  }

  return [...bySpecifier.entries()].map(([specifier, kind]) => ({
    specifier,
    kind,
  }));
}
