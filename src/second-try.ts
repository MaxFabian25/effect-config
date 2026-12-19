/**
 * `effect-config test`: runs a test command and gives failing tests a second try.
 * Their files run again in a new process. When they pass, the whole command has
 * to pass once more, because the first failure can have cut other work short: a
 * `--bail`, a `posttest` script or a coverage limit. A test that needed this is
 * named as unreliable and does not fail the run.
 *
 * `bun test --retry` can't do this: it skips beforeAll failures and never says
 * which test needed the retry.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Console, Effect, Result, Schema } from "effect";
import {
  appendToActions,
  changedFiles,
  isPullRequest,
  pullRequestBase,
  runShell,
} from "./ci.ts";
import type { CiError, Place } from "./ci.ts";
import { parseJsonc } from "./jsonc.ts";

type Runner = "bun" | "vitest";

/** One part of the command, between `&&`. */
type Step =
  | { readonly kind: "plain"; readonly command: string }
  | {
      readonly kind: "tests";
      readonly command: string;
      readonly runner: Runner;
      /** The same runner and options without its paths. */
      readonly rerun: string;
    };

export interface TestResult {
  readonly file: string;
  readonly name: string;
  readonly result: "passed" | "failed" | "skipped";
}

interface Report {
  readonly tests: ReadonlyArray<TestResult>;
  /** Whether something failed that belongs to no test, such as an unhandled rejection. */
  readonly loose: boolean;
}

/** Stands for a failed hook, or for a file that Vitest could not load. */
const SETUP = "(setup)";

const SHELL_SYNTAX =
  /[$`'"()|;<>\\\n]|&(?!&)|(?<!&)&$|(?:^|&&)\s*(?:cd|export|source|\.|\w+=\S*)(?:\s|$)/u;
const GLOB = /[*?[{]/u;
const REPORTER = {
  bun: (file: string) => `--reporter=junit --reporter-outfile=${file}`,
  vitest: (file: string) =>
    `--reporter=default --reporter=junit --outputFile.junit=${file}`,
} as const;

/** Follows `bun run NAME` to the script it stands for. */
function resolveScript(
  command: string,
  scripts: Readonly<Record<string, string>>,
): string {
  let text = command.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    const [bun, run, name = "", ...rest] = text.split(/\s+/u);
    const script = scripts[name];
    if (bun !== "bun" || run !== "run" || script === undefined) break;
    text = [script.trim(), ...rest].join(" ");
  }
  return text;
}

function parseStep(
  command: string,
  scripts: Readonly<Record<string, string>>,
  exists: (file: string) => boolean,
): Step {
  const plain: Step = { kind: "plain", command };
  const text = resolveScript(command, scripts);
  if (SHELL_SYNTAX.test(text) || text.includes("&&")) return plain;
  const words = text.split(/\s+/u);
  const bun = /^bun(?: -\S+)* test(?= |$)/u.exec(words.join(" "))?.[0];
  const vitest = /^(?:bunx(?: -\S+)* )?vitest run(?= |$)/u.exec(
    words.join(" "),
  )?.[0];
  const start = bun ?? vitest;
  if (start === undefined || /\s--(?:reporter|outputFile)\b/u.test(text)) {
    return plain;
  }
  const rest = words.slice(start.split(" ").length);
  const options = rest.filter((word, index) => {
    if (word.startsWith("-")) return true;
    // A word behind an option can be its value, such as `--root app`. A path
    // that stays for this reason only makes the second try run more files.
    if (/^-[^=]*$/u.test(rest[index - 1] ?? "")) return true;
    return !(GLOB.test(word) || exists(word.replace(/^\.\//u, "")));
  });
  return {
    kind: "tests",
    command,
    runner: bun === undefined ? "vitest" : "bun",
    rerun: [start, ...options].join(" "),
  };
}

/** Splits `a && b`. Any other shell syntax keeps the command in one piece. */
export function parseCommand(
  command: string,
  scripts: Readonly<Record<string, string>>,
  exists: (file: string) => boolean,
): ReadonlyArray<Step> {
  if (SHELL_SYNTAX.test(command)) return [{ kind: "plain", command }];
  return command
    .split("&&")
    .map((part) => parseStep(part.trim(), scripts, exists));
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function unescapeXml(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([\da-f]+)|(\w+));/giu,
    (all, dec, hex, name) =>
      name === undefined
        ? String.fromCodePoint(
            dec === undefined ? Number.parseInt(String(hex), 16) : Number(dec),
          )
        : (ENTITIES[String(name)] ?? all),
  );
}

function attribute(tag: string, name: string): string {
  return unescapeXml(
    new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag)?.[1] ?? "",
  );
}

/** Reads the JUnit report of either runner, with the stderr of the same run. */
export function readReport(
  runner: Runner,
  xml: string,
  stderr: string,
): Report {
  const tests: Array<TestResult> = [];
  for (const [, tag = "", body = ""] of xml.matchAll(
    /<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu,
  )) {
    const group = attribute(tag, "classname");
    const file = runner === "bun" ? attribute(tag, "file") : group;
    const own = attribute(tag, "name");
    // Bun lists the innermost describe first.
    const outer = runner === "bun" ? group.split(" > ").reverse() : [];
    const setup = runner === "bun" ? own === "(unnamed)" : own === file;
    tests.push({
      file,
      name: [...outer.filter(Boolean), setup ? SETUP : own].join(" > "),
      result: /<(?:failure|error)\b/u.test(body)
        ? "failed"
        : /<skipped\b/u.test(body)
          ? "skipped"
          : "passed",
    });
  }
  const root = /<testsuites\b[^>]*>/u.exec(xml)?.[0] ?? "";
  const said = stripVTControlCharacters(stderr);
  const count = (word: string) =>
    Number(new RegExp(`^\\s*(\\d+) ${word}s?$`, "mu").exec(said)?.[1] ?? 0);
  const failed = tests.filter(({ result }) => result === "failed").length;
  // Bun leaves a file that failed to load out of the report, and Vitest 3 and 4
  // leave out unhandled errors. What they print has both.
  const loose =
    runner === "bun"
      ? count("error") > 0 || count("fail") !== failed
      : attribute(root, "errors") !== "0" || said.includes("Unhandled Errors");
  return { tests, loose: loose || tests.some(({ file }) => file === "") };
}

/**
 * Whether a test that failed has passed in a later run. A test that was skipped
 * there has not. A hook or a describe that fails is in the report only while it
 * fails, so a test behind it has to pass.
 */
export function passedIn(
  { tests }: Report,
  { file, name }: Pick<TestResult, "file" | "name">,
): boolean {
  const own = tests.filter((test) => test.file === file);
  const same = own.filter((test) => test.name === name);
  if (same.length > 0) return same.every(({ result }) => result === "passed");
  const group = name.endsWith(SETUP)
    ? name.slice(0, -SETUP.length)
    : `${name} > `;
  return own.some(
    (test) => test.result === "passed" && test.name.startsWith(group),
  );
}

/** Vitest names a file from its own root, which can differ from this folder. */
const sameFile = (a: string, b: string): boolean =>
  a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

// oxlint-disable-next-line anti-slop/require-excess-property-error -- package.json holds more than the scripts
const decodeScripts = Schema.decodeUnknownResult(
  Schema.Struct({
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
  { onExcessProperty: "ignore" },
);

function readScripts(cwd: string): Readonly<Record<string, string>> {
  const file = path.join(cwd, "package.json");
  if (!fs.existsSync(file)) return {};
  const parsed = Result.flatMap(
    parseJsonc(fs.readFileSync(file, "utf8")),
    decodeScripts,
  );
  return Result.isSuccess(parsed) ? (parsed.success.scripts ?? {}) : {};
}

/**
 * Why these files get no second try, if they don't. A pull request's own test
 * files get none, because that is where an unreliable test would come in.
 */
function refusal(place: Place, report: Report): string | undefined {
  const failed = report.tests.filter(({ result }) => result === "failed");
  if (failed.length === 0 || report.loose) {
    return "something outside a test failed";
  }
  if (!isPullRequest(place)) return undefined;
  const changed = Result.flatMap(pullRequestBase(place), (base) =>
    changedFiles(place, base),
  );
  if (Result.isFailure(changed)) {
    return `the pull request's files are unknown: ${changed.failure}`;
  }
  const own = failed.find(({ file }) =>
    changed.success.some((other) => sameFile(other, file)),
  );
  return own === undefined
    ? undefined
    : `this pull request changes ${own.file}`;
}

const runTests = Effect.fn("runTests")(function* (
  place: Place,
  step: Extract<Step, { readonly kind: "tests" }>,
  folder: string,
) {
  const attempt = Effect.fn("attempt")(function* (
    name: string,
    command: string,
    files: ReadonlyArray<string> = [],
  ) {
    const file = path.join(folder, name);
    fs.rmSync(file, { force: true });
    const { exitCode, stderr } = yield* runShell(
      place,
      `${command} ${REPORTER[step.runner](file)}${files.length > 0 ? ' "$@"' : ""}`,
      files,
    );
    const report = fs.existsSync(file)
      ? readReport(step.runner, fs.readFileSync(file, "utf8"), stderr)
      : undefined;
    return { exitCode, report };
  });

  const first = yield* attempt("first.xml", step.command);
  if (first.exitCode === 0) return 0;
  const refused =
    first.report === undefined
      ? "the test runner stopped without a report"
      : refusal(place, first.report);
  if (first.report === undefined || refused !== undefined) {
    yield* Console.error(
      `No second try, because ${refused ?? "there is no report"}.`,
    );
    return first.exitCode;
  }

  const failed = first.report.tests.filter(({ result }) => result === "failed");
  const stillFailing = Effect.fn("stillFailing")(function* (
    report: Report | undefined,
  ) {
    const still = failed.filter(
      (test) => report === undefined || !passedIn(report, test),
    );
    if (still.length === 0) return false;
    yield* Console.error("\nNot passed on the second try:");
    for (const { file, name } of still) {
      yield* Console.error(`- ${file}: ${name}`);
    }
    return true;
  });

  const files = [...new Set(failed.map(({ file }) => file))];
  yield* Console.log(`\nSecond try for ${files.join(", ")}.`);
  const quick = yield* attempt(
    "quick.xml",
    step.rerun,
    step.runner === "bun" ? files.map((file) => `./${file}`) : files,
  );
  if (yield* stillFailing(quick.report)) return first.exitCode;

  yield* Console.log("\nThey passed, so the whole command runs once more.");
  const whole = yield* attempt("whole.xml", step.command);
  if (whole.exitCode !== 0) return whole.exitCode;
  if (yield* stillFailing(whole.report)) return first.exitCode;

  yield* Console.log(
    "\nUnreliable tests, which passed only on the second try:",
  );
  for (const { file, name } of failed) {
    yield* Console.log(`- ${file}: ${name}`);
    if (place.env["GITHUB_ACTIONS"] === "true") {
      yield* Console.log(`::warning title=Unreliable test::${file}: ${name}`);
    }
  }
  appendToActions(
    place,
    "GITHUB_STEP_SUMMARY",
    [
      "### Unreliable tests",
      "",
      "These failed once and passed on the second try.",
      "",
      ...failed.map(({ file, name }) => `- \`${file}\`: ${name}`),
    ].join("\n"),
  );
  return 0;
});

export const runWithSecondTry = Effect.fn("runWithSecondTry")(function* (
  place: Place,
  command: string,
): Effect.fn.Return<number, CiError> {
  const steps = parseCommand(command, readScripts(place.cwd), (file) =>
    fs.existsSync(path.join(place.cwd, file)),
  );
  if (steps.every(({ kind }) => kind === "plain")) {
    yield* Console.log(
      "No second try: this command is neither `bun test` nor `vitest run`.",
    );
  }
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "effect-config-test-"));
  const run = Effect.gen(function* () {
    for (const step of steps) {
      const exitCode =
        step.kind === "plain"
          ? (yield* runShell(place, step.command)).exitCode
          : yield* runTests(place, step, folder);
      if (exitCode !== 0) return exitCode;
    }
    return 0;
  });
  return yield* Effect.ensuring(
    run,
    Effect.sync(() => {
      fs.rmSync(folder, { recursive: true, force: true });
    }),
  );
});
