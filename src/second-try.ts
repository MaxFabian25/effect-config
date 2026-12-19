/**
 * `effect-config test`: runs a test command and gives each failing test file one
 * more try in a new process. A test that passes only then is named as
 * unreliable and does not fail the run.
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

export interface FailedTest {
  readonly file: string;
  readonly name: string;
}

interface Report {
  readonly files: ReadonlySet<string>;
  readonly failed: ReadonlyArray<FailedTest>;
  /** Failures that belong to no test, such as an unhandled rejection. */
  readonly loose: boolean;
}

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
  const options = words.slice(start.split(" ").length).filter((word) => {
    const file = word.replace(/^\.\//u, "");
    return word.startsWith("-") || !(GLOB.test(word) || exists(file));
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
  const files = new Set<string>();
  const failed: Array<FailedTest> = [];
  for (const [, tag = "", body = ""] of xml.matchAll(
    /<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu,
  )) {
    const group = attribute(tag, "classname");
    const file = runner === "bun" ? attribute(tag, "file") : group;
    files.add(file);
    if (!/<(?:failure|error)\b/u.test(body)) continue;
    // Bun lists the innermost describe first.
    const outer = runner === "bun" ? group.split(" > ").reverse() : [];
    const name = [...outer.filter(Boolean), attribute(tag, "name")].join(" > ");
    failed.push({ file, name: name === file ? "(setup)" : name });
  }
  const root = /<testsuites\b[^>]*>/u.exec(xml)?.[0] ?? "";
  // Bun leaves a file that failed to load out of the report, so its own
  // summary has to agree with the report.
  const count = (word: string) =>
    Number(
      new RegExp(`^\\s*(\\d+) ${word}s?$`, "mu").exec(
        stripVTControlCharacters(stderr),
      )?.[1] ?? 0,
    );
  const loose =
    runner === "bun"
      ? count("error") > 0 || count("fail") !== failed.length
      : attribute(root, "errors") !== "0";
  return { files, failed, loose: loose || files.has("") };
}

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
  if (report.failed.length === 0 || report.loose) {
    return "something outside a test failed";
  }
  if (!isPullRequest(place)) return undefined;
  const changed = Result.flatMap(pullRequestBase(place), (base) =>
    changedFiles(place, base),
  );
  if (Result.isFailure(changed)) {
    return `the pull request's files are unknown: ${changed.failure}`;
  }
  const own = report.failed.find(({ file }) => changed.success.includes(file));
  return own === undefined
    ? undefined
    : `this pull request changes ${own.file}`;
}

const runTests = Effect.fn("runTests")(function* (
  place: Place,
  step: Extract<Step, { readonly kind: "tests" }>,
  folder: string,
) {
  const report = (name: string, stderr: string) => {
    const file = path.join(folder, name);
    return fs.existsSync(file)
      ? readReport(step.runner, fs.readFileSync(file, "utf8"), stderr)
      : undefined;
  };
  const withReport = (name: string) =>
    REPORTER[step.runner](path.join(folder, name));

  const first = yield* runShell(
    place,
    `${step.command} ${withReport("first.xml")}`,
  );
  if (first.exitCode === 0) return 0;
  const found = report("first.xml", first.stderr);
  const refused =
    found === undefined
      ? "the test runner stopped without a report"
      : refusal(place, found);
  if (found === undefined || refused !== undefined) {
    yield* Console.error(
      `No second try, because ${refused ?? "there is no report"}.`,
    );
    return first.exitCode;
  }

  const files = [...new Set(found.failed.map(({ file }) => file))];
  yield* Console.log(`\nSecond try for ${files.join(", ")}.`);
  const second = yield* runShell(
    place,
    `${step.rerun} ${withReport("second.xml")} "$@"`,
    step.runner === "bun" ? files.map((file) => `./${file}`) : files,
  );
  if (second.exitCode !== 0) return second.exitCode;
  // Bun passes when a file it was given ran no test.
  const ran = report("second.xml", second.stderr)?.files ?? new Set<string>();
  const missing = files.filter((file) => !ran.has(file));
  if (missing.length > 0) {
    yield* Console.error(`The second try did not run ${missing.join(", ")}.`);
    return first.exitCode;
  }
  yield* Console.log(
    "\nUnreliable tests, which passed only on the second try:",
  );
  for (const { file, name } of found.failed) {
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
      ...found.failed.map(({ file, name }) => `- \`${file}\`: ${name}`),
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
      fs.rmSync(path.join(folder, "first.xml"), { force: true });
      fs.rmSync(path.join(folder, "second.xml"), { force: true });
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
