/**
 * Decides which tests and checks a change needs. `select` is pure: the files,
 * the changed paths and the configuration go in, and the choice comes out with
 * a reason for each item. Any doubt selects everything.
 */
import { Result, Schema } from "effect";
import { buildGraph, type Graph, isCode, type Tree } from "./affected-graph.ts";

export const CONFIG_FILE = ".effect-affected.json";

const Strings = Schema.Array(Schema.NonEmptyString);

const Check = Schema.Struct({
  name: Schema.NonEmptyString,
  /** Shell command. Without one, a workflow runs the check from the outputs. */
  run: Schema.optional(Schema.NonEmptyString),
  /** Globs. Without them the check runs for every change. */
  paths: Schema.optional(Strings),
});
export type Check = typeof Check.Type;

/** What the code cannot show. Every key is optional. */
export const AffectedConfig = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  /** The test command, to which the selected files are added. */
  test: Schema.optional(Schema.NonEmptyString),
  /** Test files that every change runs. */
  always: Schema.optional(Strings),
  /** Test files, with the globs of what they read unseen. */
  reads: Schema.optional(Schema.Record(Schema.String, Strings)),
  /** Globs of files that no test or check reads. */
  ignore: Schema.optional(Strings),
  checks: Schema.optional(Schema.Array(Check)),
});
export type AffectedConfig = typeof AffectedConfig.Type;

export class AffectedConfigError extends Schema.TaggedError<
  AffectedConfigError,
  { readonly brand: unique symbol }
>()("AffectedConfigError", { message: Schema.String }) {}

/** The repository's tests. */
export interface Tests {
  /** The whole suite, as a shell command. */
  readonly all: string;
  /** Runs the files added to it, or undefined when only the whole suite runs. */
  readonly some: string | undefined;
  readonly files: ReadonlyArray<string>;
}

export interface Project {
  readonly tree: Tree;
  readonly tests: Tests | undefined;
  readonly config: AffectedConfig;
}

export type Selection =
  | { readonly kind: "everything"; readonly reason: string }
  | {
      readonly kind: "some";
      /** Each selected test file or check with the change that caused it. */
      readonly tests: ReadonlyMap<string, string>;
      readonly checks: ReadonlyMap<string, string>;
    };

/** Files that shape every check, wherever they are. */
const GLOBAL =
  /^(?:\.\.\/)*\.github\/(?:workflows|actions)\/|(?:^|\/)(?:package\.json|bun\.lockb?|bunfig\.toml|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/[^/]+|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|tox\.ini|conftest\.py|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitmodules|\.gitattributes|\.effect-affected\.json)$/u;

/** The names `bun test` runs. It skips node_modules and folders with a dot. */
const BUN_TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/u;
const SKIPPED_FOLDER = /(?:^|\/)(?:node_modules|\.[^/]+)\//u;
const LOOKS_LIKE_TEST =
  /(?:[._](?:test|spec)s?\.[a-z]+|Tests?\.swift|(?:^|\/)test_[^/]*\.py|_test\.(?:py|go|rs|exs))$/u;
const SHELL = /[&|;<>$`"'\\()]/u;

interface BunTest {
  readonly command: string;
  readonly roots: ReadonlyArray<string>;
}

/** Splits `bun [flags] test [flags] [paths]`. Any other command has no split. */
export function parseBunTest(script: string): BunTest | undefined {
  const words = script.trim().split(/\s+/u);
  const at = words.indexOf("test");
  if (SHELL.test(script) || words[0] !== "bun" || at < 1) return undefined;
  if (words.slice(1, at).some((word) => !word.startsWith("-")))
    return undefined;
  const flags: Array<string> = [];
  const roots: Array<string> = [];
  for (const word of words.slice(at + 1)) {
    const isValue = /^\d+$/u.test(word) && flags.length > 0;
    (word.startsWith("-") || isValue ? flags : roots).push(word);
  }
  return { command: [...words.slice(0, at + 1), ...flags].join(" "), roots };
}

function underRoot(file: string, root: string): boolean {
  const at = root.replace(/^\.\//u, "").replace(/\/$/u, "");
  if (/[*?{[]/u.test(at)) return new Bun.Glob(at).match(file);
  // Without `./`, Bun takes the word as part of the file's path.
  if (!root.startsWith("./")) return file.includes(at);
  return at === "." || file === at || file.startsWith(`${at}/`);
}

/** Finds the tests that the repository's own command runs. */
export function findTests(
  files: Iterable<string>,
  script: string | undefined,
  config: AffectedConfig,
  ignoredByBun: ReadonlyArray<string> = [],
): Tests | undefined {
  const named = config.test ?? script;
  const bun = parseBunTest(named ?? "bun test");
  const ignored = matcher([...(config.ignore ?? []), ...ignoredByBun]);
  const found = [...files]
    .filter(
      (file) =>
        BUN_TEST.test(file) &&
        !SKIPPED_FOLDER.test(file) &&
        !file.startsWith("../") &&
        !ignored(file) &&
        (bun === undefined ||
          bun.roots.length === 0 ||
          bun.roots.some((root) => underRoot(file, root))),
    )
    .sort();
  if (named === undefined && found.length === 0) return undefined;
  return {
    all: config.test ?? (script === undefined ? "bun test" : "bun run test"),
    some: bun?.command ?? config.test,
    files: found,
  };
}

type Match = (file: string) => boolean;

function matcher(globs: ReadonlyArray<string>): Match {
  const compiled = globs.map((glob) => new Bun.Glob(glob));
  return (file) => compiled.some((glob) => glob.match(file));
}

/** A listed test or path that is gone would silently stop selecting anything. */
export function findConfigErrors(project: Project): ReadonlyArray<string> {
  const { config, tests, tree } = project;
  const testFiles = tests?.files ?? [];
  const missing = (
    key: string,
    globs: ReadonlyArray<string>,
    files: Iterable<string>,
    what: string,
  ) => {
    const all = [...files];
    return globs
      .filter((glob) => !all.some(matcher([glob])))
      .map((glob) => `${key} lists ${glob}, which matches no ${what}`);
  };
  const checks = config.checks ?? [];
  const names = checks.map(({ name }) => name);
  return [
    ...missing("always", config.always ?? [], testFiles, "test file"),
    ...Object.entries(config.reads ?? {}).flatMap(([test, globs]) => [
      ...missing("reads", [test], testFiles, "test file"),
      ...missing(`reads of ${test}`, globs, tree.files, "file"),
    ]),
    ...checks.flatMap(({ name, paths }) =>
      missing(`check ${name}`, paths ?? [], tree.files, "file"),
    ),
    ...names
      .filter((name, index) => names.indexOf(name) !== index)
      .map((name) => `checks names ${name} twice`),
  ];
}

export function select(
  changed: ReadonlyArray<string>,
  project: Project,
  makeGraph: typeof buildGraph = buildGraph,
): Selection {
  const { config, tests, tree } = project;
  const everything = (reason: string): Selection => ({
    kind: "everything",
    reason,
  });
  const testFiles = new Set(tests?.files ?? []);
  const ignored = matcher(config.ignore ?? []);
  for (const file of changed) {
    if (GLOBAL.test(file)) return everything(`${file} changed`);
    const unknownTest =
      LOOKS_LIKE_TEST.test(file) && tree.files.has(file) && !ignored(file);
    if (unknownTest && !testFiles.has(file) && BUN_TEST.test(file)) {
      return everything(
        `${file} looks like a test that the suite does not run`,
      );
    }
  }

  const checks = (config.checks ?? []).map((check) => ({
    name: check.name,
    matches: check.paths === undefined ? undefined : matcher(check.paths),
  }));
  const reads = Object.entries(config.reads ?? {}).map(([test, globs]) => ({
    tests: [...testFiles].filter(matcher([test])),
    matches: matcher(globs),
  }));
  const seeds = new Set([
    ...testFiles,
    ...[...tree.files].filter(
      (file) =>
        isCode(file) && checks.some(({ matches }) => matches?.(file) === true),
    ),
  ]);
  const isTest = (file: string) =>
    testFiles.has(file) || /(?:^|\/)(?:__)?tests?(?:__)?\//u.test(file);
  const graph: Graph = makeGraph(tree, seeds, isTest);

  const selected = new Map<string, string>();
  const selectedChecks = new Map<string, string>();
  for (const file of changed) {
    // What the change reaches, with how. Iterating also visits what it adds.
    const reached = new Map<string, string>([[file, "changed"]]);
    const runs = new Set([file]);
    let placed = LOOKS_LIKE_TEST.test(file) && !tree.files.has(file);
    for (const [input, how] of reached) {
      const via = (verb: string) =>
        input === file ? `${verb} ${file}` : `${verb} ${input} (${how})`;
      const readers = [
        ...graph.readersOf(input),
        ...reads
          .filter(({ matches }) => matches(input))
          .flatMap((entry) =>
            entry.tests.map((test) => ({ file: test, use: "reads" as const })),
          ),
      ];
      for (const reader of readers) {
        if (
          reader.use === "imports" &&
          runs.has(input) &&
          !runs.has(reader.file)
        ) {
          runs.add(reader.file);
          // Visited again, because what it runs changed.
          const before = reached.get(reader.file);
          if (before !== undefined) reached.delete(reader.file);
          reached.set(reader.file, before ?? via("imports"));
        } else if (!reached.has(reader.file)) {
          reached.set(reader.file, via(reader.use));
        }
      }
      if (testFiles.has(input)) {
        placed = true;
        if (!selected.has(input)) selected.set(input, how);
      }
      if (!runs.has(input)) continue;
      for (const { matches, name } of checks) {
        if (matches?.(input) !== true) continue;
        placed = true;
        if (!selectedChecks.has(name)) {
          selectedChecks.set(
            name,
            input === file ? `${file} changed` : `${input} ${how}`,
          );
        }
      }
    }
    if (!placed && !ignored(file)) {
      return everything(`no test or check is known to read ${file}`);
    }
  }
  if (changed.length > 0) {
    const always = matcher(config.always ?? []);
    for (const test of testFiles) {
      if (always(test) && !selected.has(test))
        selected.set(test, "always runs");
    }
    for (const { matches, name } of checks) {
      if (matches === undefined) selectedChecks.set(name, "always runs");
    }
  }
  if (selected.size > 0 && tests?.some === undefined) {
    const [test, reason] = [...selected][0] ?? ["", ""];
    return everything(
      `${test} is affected (${reason}) and the test command takes no files`,
    );
  }
  return { kind: "some", tests: selected, checks: selectedChecks };
}

export const decodeConfig = (input: unknown) =>
  Result.mapError(
    Schema.decodeUnknownResult(AffectedConfig)(input, {
      onExcessProperty: "error",
    }),
    (error) =>
      new AffectedConfigError({ message: `${CONFIG_FILE}: ${error.message}` }),
  );
