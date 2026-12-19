/**
 * Which files a test depends on, read from the code: what it imports, and the
 * files, folders and globs that its strings name. `select` in affected.ts walks
 * the result backwards from the changed files.
 */
import * as path from "node:path";
import { Result, Schema } from "effect";
import { parseJsonc } from "./jsonc.ts";

/** The project as Git sees it. Paths are relative to the project folder. */
export interface Tree {
  readonly files: ReadonlySet<string>;
  /** Files that only the base had. A reader that still names one is affected. */
  readonly deleted: ReadonlySet<string>;
  readonly read: (file: string) => string;
}

/** `imports` runs the other file's code. `reads` may only look at its text. */
export type Use = "imports" | "reads";

export interface Reader {
  readonly file: string;
  readonly use: Use;
}

export interface Graph {
  /** Who uses this file, directly, by folder or by glob. */
  readonly readersOf: (file: string) => ReadonlyArray<Reader>;
}

interface PathText {
  readonly text: string;
  /** The code builds a path with it, so one word such as `docs` is a folder. */
  readonly isPath: boolean;
}

interface References {
  readonly imports: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<PathText>;
}

interface Package {
  readonly dir: string;
  readonly name: string | undefined;
  readonly exports: unknown;
  readonly imports: unknown;
  readonly entries: ReadonlyArray<string>;
}

const CODE = /\.[cm]?[jt]sx?$/u;
const EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  ".cts",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];
const STRING =
  /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\[\s\S])*)`/gu;
const BETWEEN_WORDS = /[\s"'`=:,;()<>|&]+/u;
const PATH_CALL = /\b(?:join|resolve|URL)\(\s*(?:[^()"'`]|\([^()]*\))*$/u;
const IMPORT_TEXT =
  /\b(?:from|import|require)\s*\(?\s*["']([^"'\n]+)["']|\bimport\.meta\.resolve\(\s*["']([^"'\n]+)["']/gu;

export function isCode(file: string): boolean {
  return CODE.test(file);
}

function toPosix(file: string): string {
  return path.posix.normalize(file).replace(/\/$/u, "");
}

/** Replaces each `${…}` with `*`, and yields the code inside it. */
function splitTemplate(source: string): {
  readonly text: string;
  readonly code: ReadonlyArray<string>;
} {
  const code: Array<string> = [];
  let text = "";
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== "$" || source[i + 1] !== "{") {
      text += source[i] ?? "";
      continue;
    }
    let depth = 1;
    const start = i + 2;
    for (i = start; i < source.length && depth > 0; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") depth -= 1;
    }
    i -= 1;
    code.push(source.slice(start, i));
    text += "*";
  }
  return { text, code };
}

function* pathTexts(code: string): Generator<PathText> {
  let run: Array<string> = [];
  let end = -1;
  let inPathCall = false;
  for (const match of code.matchAll(STRING)) {
    const template = splitTemplate(match[3] ?? "");
    for (const inner of template.code) yield* pathTexts(inner);
    const text = match[1] ?? match[2] ?? template.text;
    if (!/^\s*,\s*$/u.test(code.slice(end, match.index)) || end < 0) {
      run = [];
      inPathCall = PATH_CALL.test(
        code.slice(Math.max(0, match.index - 200), match.index),
      );
    }
    end = match.index + match[0].length;
    yield { text, isPath: inPathCall };
    for (const word of text.split(BETWEEN_WORDS)) {
      if (word !== text) yield { text: word, isPath: false };
    }
    // join(root, "config", "app.json") names config/app.json.
    run = [...run.slice(-7), text.replace(/^\/+|\/+$/gu, "")];
    for (let from = 0; from < run.length - 1; from += 1) {
      yield { text: run.slice(from).join("/"), isPath: true };
    }
  }
}

/** Reads one source file. Comments and types are dropped when it parses. */
export function references(file: string, source: string): References {
  const loader = file.endsWith("x") ? "tsx" : "ts";
  const transpiler = new Bun.Transpiler({ loader });
  const body = source.replace(/^#!.*/u, "");
  let code = body;
  let imports: ReadonlyArray<string>;
  try {
    imports = transpiler.scanImports(body).map((item) => item.path);
    code = transpiler.transformSync(body);
  } catch {
    // A file that does not parse, such as a fixture, still names what it uses.
    imports = [...body.matchAll(IMPORT_TEXT)].flatMap(
      (match) => match[1] ?? match[2] ?? [],
    );
  }
  const paths = new Map<string, PathText>();
  for (const item of pathTexts(code)) {
    if (item.text.length < 2 || item.text.length > 300) continue;
    if (!paths.has(item.text) || item.isPath) paths.set(item.text, item);
  }
  return { imports, paths: [...paths.values()] };
}

/** A glob, or a template whose `*` stands for anything, as an expression. */
function globRegExp(glob: string): RegExp {
  const body = glob
    .replace(/[.+^$()|[\]\\]/gu, "\\$&")
    .replace(/\{([^{}]*)\}/gu, (_, inner: string) =>
      inner.includes(",") ? `(?:${inner.replaceAll(",", "|")})` : inner,
    )
    .replace(/[{}]/gu, "\\$&")
    .replace(/\*\*\/|\*+|\?/gu, (star) =>
      star === "**/" ? "(?:.*/)?" : star === "?" ? "[^/]" : ".*",
    );
  return new RegExp(`^${body}$`, "u");
}

const decodeManifest = Schema.decodeUnknownResult(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    exports: Schema.optional(Schema.Unknown),
    imports: Schema.optional(Schema.Unknown),
    main: Schema.optional(Schema.String),
    module: Schema.optional(Schema.String),
  }),
  { onExcessProperty: "ignore" },
);
const decodePaths = Schema.decodeUnknownResult(
  Schema.Struct({
    compilerOptions: Schema.Struct({
      baseUrl: Schema.optional(Schema.String),
      paths: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    }),
  }),
  { onExcessProperty: "ignore" },
);

function readPackage(tree: Tree, file: string): ReadonlyArray<Package> {
  const parsed = Result.flatMap(parseJsonc(tree.read(file)), decodeManifest);
  if (Result.isFailure(parsed)) return [];
  const { exports, imports, main, module, name } = parsed.success;
  return [
    {
      dir: path.posix.dirname(file),
      name,
      exports,
      imports,
      entries: [module, main, "src/index", "index"].filter(
        (entry) => entry !== undefined,
      ),
    },
  ];
}

/** Every file an `exports` or `imports` entry can stand for, in any condition. */
function* targets(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) yield* targets(item);
  }
}

function mapped(map: unknown, key: string): ReadonlyArray<string> {
  if (typeof map === "string") return key === "." ? [map] : [];
  if (typeof map !== "object" || map === null) return [];
  const entries = Object.entries(map);
  if (!entries.some(([name]) => /^[.#]/u.test(name))) {
    return key === "." ? [...targets(map)] : [];
  }
  return entries.flatMap(([name, value]) => {
    if (name === key) return [...targets(value)];
    const [before, after] = name.split("*");
    if (before === undefined || after === undefined) return [];
    if (!key.startsWith(before) || !key.endsWith(after)) return [];
    const star = key.slice(before.length, key.length - after.length);
    return [...targets(value)].map((target) => target.replaceAll("*", star));
  });
}

function ancestors(file: string): ReadonlyArray<string> {
  const dirs: Array<string> = [];
  let dir = path.posix.dirname(file);
  while (dir !== "." && dir !== "/" && dir !== "..") {
    dirs.push(dir);
    dir = path.posix.dirname(dir);
  }
  return dirs;
}

/**
 * Reads the code that `seeds` reach. `isTest` says which files hold test code,
 * where a bare file name counts as a read of every file with that name.
 */
export function buildGraph(
  tree: Tree,
  seeds: Iterable<string>,
  isTest: (file: string) => boolean,
  scan: (file: string, source: string) => References = references,
): Graph {
  const known = new Set([...tree.files, ...tree.deleted]);
  const dirs = new Set([...known].flatMap(ancestors));
  const byName = new Map<string, Array<string>>();
  /** Every file and folder name, also without its ending. Most strings hold none. */
  const names = new Set<string>();
  for (const file of known) {
    for (const name of file.split("/")) names.add(name);
    names.add(path.posix.basename(file).replace(CODE, ""));
    const name = path.posix.basename(file);
    const same = byName.get(name);
    if (same === undefined) byName.set(name, [file]);
    else same.push(file);
  }
  const packages = [...tree.files]
    .filter((file) => path.posix.basename(file) === "package.json")
    .flatMap((file) => readPackage(tree, file))
    .sort((a, b) => b.dir.length - a.dir.length);
  const aliases = [...tree.files]
    .filter((file) => path.posix.basename(file) === "tsconfig.json")
    .flatMap((file) => {
      const parsed = Result.flatMap(parseJsonc(tree.read(file)), decodePaths);
      if (Result.isFailure(parsed)) return [];
      const { baseUrl = ".", paths } = parsed.success.compilerOptions;
      const dir = path.posix.dirname(file);
      return [{ dir, base: path.posix.join(dir, baseUrl), paths }];
    });

  const readers = new Map<string, Map<string, Use>>();
  const globs = new Map<string, { pattern: RegExp; readers: Set<string> }>();
  const queue: Array<string> = [];
  const visited = new Set<string>();
  const visit = (file: string) => {
    if (visited.has(file) || !isCode(file) || !tree.files.has(file)) return;
    visited.add(file);
    queue.push(file);
  };
  const link = (input: string, reader: string, use: Use) => {
    if (input === reader) return;
    const uses = readers.get(input) ?? new Map<string, Use>();
    readers.set(input, uses);
    if (uses.get(reader) !== "imports") uses.set(reader, use);
    visit(input);
  };

  const inPackage = (dir: string, file: string) =>
    dir === "." || file === dir || file.startsWith(`${dir}/`);
  const ownerDir = (file: string) =>
    packages.find((item) => inPackage(item.dir, file))?.dir ?? ".";
  const probe = (target: string): string | undefined => {
    const base = toPosix(target);
    return [
      ...EXTENSIONS.map((extension) => base + extension),
      ...EXTENSIONS.map((extension) => base.replace(CODE, "") + extension),
    ].find((candidate) => known.has(candidate));
  };

  /** The project file, or the whole package, that an import stands for. */
  const importTargets = (
    reader: string,
    specifier: string,
  ): ReadonlyArray<string> => {
    const name = specifier.replace(/[?#].*$/u, (rest) =>
      specifier.startsWith("#") ? rest : "",
    );
    if (/^\.{0,2}\//u.test(name) || name === "." || name === "..") {
      const file = probe(path.posix.join(path.posix.dirname(reader), name));
      return file === undefined ? [] : [file];
    }
    const alias = aliases
      .filter(({ dir }) => inPackage(dir, reader))
      .flatMap(({ base, paths }) =>
        mapped(
          Object.fromEntries(
            Object.entries(paths).map(([key, value]) => [`#${key}`, value]),
          ),
          `#${name}`,
        ).map((target) => path.posix.join(base, target)),
      )
      .flatMap((target) => probe(target) ?? []);
    if (alias.length > 0) return alias;
    const own = packages.find((item) => inPackage(item.dir, reader));
    const found = name.startsWith("#")
      ? own
      : packages.find(
          (item) =>
            item.name !== undefined &&
            (name === item.name || name.startsWith(`${item.name}/`)),
        );
    if (found === undefined) return [];
    const subpath = name.startsWith("#")
      ? name
      : `.${name.slice(found.name?.length ?? 0)}`;
    const files = [
      ...mapped(name.startsWith("#") ? found.imports : found.exports, subpath),
      ...(subpath === "." && found.exports === undefined ? found.entries : []),
      ...(found.exports === undefined ? [subpath] : []),
    ].flatMap((target) => probe(path.posix.join(found.dir, target)) ?? []);
    // Its built output is not in Git, so any of its files can be behind it.
    return files.length > 0 ? files : [`${found.dir}/`];
  };

  const readPath = (reader: string, { text, isPath }: PathText) => {
    const cleaned = text
      .replace(/^file:\/\//u, "")
      .replace(/^!/u, "")
      .replace(/[?#].*$/u, "");
    // A leading `*` is an interpolated root folder.
    const wanted = cleaned.replace(/^(?:\*+\/+|\/+)+/u, "");
    const word = path.posix.normalize(wanted || ".");
    if (/^[./]*$/u.test(word) || word.length < 2) return;
    const here = path.posix.dirname(reader);
    const bases = [...new Set([here, ownerDir(reader), "."])];
    const suffix = word.replace(/^(?:\.\.\/)+/u, "");
    if (/[*{?]/u.test(word)) {
      // A glob needs one fixed folder or file name to say anything.
      const parts = suffix.split("/");
      if (!parts.some((part) => part.length > 2 && names.has(part))) return;
      const anchors = isTest(reader) ? [`**/${suffix}`] : [];
      for (const glob of [
        ...bases.map((base) => path.posix.join(base, word)),
        ...anchors,
      ]) {
        const found = globs.get(glob) ?? {
          pattern: globRegExp(glob),
          readers: new Set<string>(),
        };
        globs.set(glob, found);
        found.readers.add(reader);
      }
      return;
    }
    const last = path.posix.basename(word);
    if (!names.has(last) && !names.has(last.replace(CODE, ""))) return;
    const exact = bases.flatMap((base) => {
      const target = toPosix(path.posix.join(base, word));
      const file = /^\.{0,2}\//u.test(text) ? probe(target) : undefined;
      return file ?? (known.has(target) ? target : []);
    });
    if (exact.length > 0) {
      for (const file of exact) link(file, reader, "reads");
      return;
    }
    const isFolder = isPath || /^\.{1,2}\/|\/$/u.test(cleaned);
    if (isFolder || suffix.includes("/")) {
      const folders = bases
        .map((base) => toPosix(path.posix.join(base, word)))
        .filter((dir) => dirs.has(dir));
      for (const dir of folders) link(`${dir}/`, reader, "reads");
      if (folders.length > 0) return;
    }
    const named = byName.get(path.posix.basename(suffix)) ?? [];
    if (!suffix.includes("/")) {
      // Outside tests a bare name counts only when it can mean one file. The
      // old path of a moved file is not a second one.
      const present = named.filter((file) => tree.files.has(file));
      if (!suffix.includes(".")) return;
      if (!isTest(reader) && present.length > 1) return;
    }
    for (const file of named) {
      if (file.endsWith(`/${suffix}`) || suffix.endsWith(`/${file}`)) {
        link(file, reader, "reads");
      }
    }
  };

  for (const seed of seeds) visit(seed);
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const found = scan(file, tree.read(file));
    for (const specifier of found.imports) {
      for (const target of importTargets(file, specifier)) {
        link(target, file, "imports");
      }
    }
    for (const text of found.paths) readPath(file, text);
  }

  const answers = new Map<string, ReadonlyArray<Reader>>();
  return {
    readersOf: (file) => {
      const answer = answers.get(file);
      if (answer !== undefined) return answer;
      const found = new Map<string, Use>();
      for (const key of [file, ...ancestors(file).map((dir) => `${dir}/`)]) {
        for (const [reader, use] of readers.get(key) ?? []) {
          if (found.get(reader) !== "imports") found.set(reader, use);
        }
      }
      for (const glob of globs.values()) {
        if (!glob.pattern.test(file)) continue;
        for (const reader of glob.readers) {
          if (!found.has(reader)) found.set(reader, "reads");
        }
      }
      found.delete(file);
      const result = [...found].map(([reader, use]) => ({ file: reader, use }));
      answers.set(file, result);
      return result;
    },
  };
}
