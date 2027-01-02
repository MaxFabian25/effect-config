/**
 * `effect-config limits`: fails when a change brings a limit into the texts that
 * agents follow without its reason beside it. `.effect-limits.json` names the
 * texts. A line in a commit's message lets a wrong refusal through.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Console, DateTime, Effect, Option, Result, Schema } from "effect";
import { findDeadGlobs, Globs, matches } from "./checks.ts";
import {
  changedFiles,
  git,
  isPullRequest,
  listFiles,
  pullRequestBase,
} from "./ci.ts";
import type { Place } from "./ci.ts";
import { parseJsonc } from "./jsonc.ts";
import {
  constantNames,
  findNewLimits,
  linkedPages,
  losesReason,
  normalWords,
} from "./limits.ts";
import type { LimitSettings, NewLimit } from "./limits.ts";
import { readBefore, readNow } from "./ratchet.ts";
import type { RatchetError } from "./ratchet.ts";

export const LIMITS_FILE = ".effect-limits.json";
/** In the folder that all worktrees of a clone share, so that the record outlives each of them. */
const RECORD = "effect-limits.jsonl";
const PASS_LINE =
  /^[ \t*-]*Not a limit:[^[\n]*\[([0-9a-f]{8})\][ \t,:-]*(.*)$/gimu;
const WHY = "<why it limits nothing>";

export class LimitsError extends Schema.TaggedError<
  LimitsError,
  { readonly brand: unique symbol }
>()("LimitsError", { message: Schema.String }) {}

const Names = Schema.Array(Schema.NonEmptyString);
const decodeSettings = Schema.decodeUnknownResult(
  Schema.Struct({
    $schema: Schema.optionalKey(Schema.String),
    texts: Globs,
    ignore: Schema.optionalKey(Globs),
    quotes: Schema.optionalKey(Names),
    pairs: Schema.optionalKey(Names),
    tests: Schema.optionalKey(Globs),
    measured: Schema.optionalKey(Names),
    deciders: Schema.NonEmptyArray(Schema.NonEmptyString),
    answer: Schema.optionalKey(Schema.NonEmptyString),
    rule: Schema.optionalKey(Schema.NonEmptyString),
  }),
  { onExcessProperty: "error" },
);

const Refusal = Schema.Struct({
  day: Schema.String,
  commit: Schema.String,
  file: Schema.String,
  id: Schema.String,
  sentence: Schema.String,
});
const RefusalLine = Schema.fromJsonString(Refusal);
const encodeRefusal = Schema.encodeEffect(RefusalLine);
const decodeRefusal = Schema.decodeUnknownOption(RefusalLine, {
  onExcessProperty: "error",
});

export interface LimitsOptions {
  /** Compares with the point where the branch left this revision. */
  readonly base: string | undefined;
  /** Checks this commit in place of the files in the folder. */
  readonly head: string | undefined;
  /** Prints what was refused in this clone, and what a commit's message let through. */
  readonly refusals: boolean;
}

const orFail = <A>(result: Result.Result<A, string>, what: string) =>
  Effect.fromResult(
    Result.mapError(
      result,
      (reason) => new LimitsError({ message: `${what}: ${reason}` }),
    ),
  );

const attempt = <A>(what: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new LimitsError({ message: `Cannot ${what}: ${String(cause)}` }),
  });

/** What commit messages say about why a sentence limits nothing, by the sentence's name in brackets. */
const passLines = (messages: string): ReadonlyMap<string, string> =>
  new Map(
    [...messages.matchAll(PASS_LINE)]
      .map(([, id = "", why = ""]) => [id.toLowerCase(), why.trim()] as const)
      .filter(([, why]) => /\p{L}{3}/u.test(why) && why !== WHY),
  );

/** The first words of a sentence, for the reader of a commit's message. The name in brackets decides. */
const opening = (sentence: string): string =>
  normalWords(sentence)
    .replace(/[[\]]/gu, "")
    .split(" ")
    .slice(0, 10)
    .join(" ");

function refusalText(limit: NewLimit, settings: LimitSettings): string {
  const [decider = ""] = settings.deciders;
  return [
    `${limit.file}:${String(limit.line)} brings in a limit without its reason: "${limit.limit}"`,
    `  ${limit.sentence}`,
    "",
    "  The limit can also just go. Take it out unless you know what goes wrong without it. Otherwise:",
    "  - Put the reason into the same sentence, bullet, paragraph or table row, or link from there to the place that has it. In a test it is the comment above the constant. One of these is a reason:",
    `    - A choice, with its day: "${decider} chose this on 3 March 2026".${settings.answer === undefined ? "" : " The day and the name of the earlier answer are enough."}`,
    '    - A harm that has happened: "On 3 March 2026 a report of nine pages hid the question on its last one." One that can\'t be undone counts before it happens: "because more tries can lock the account".',
    "  - When the check is wrong, because the sentence limits nothing or its reason does stand there, put this line into the message of a commit on this branch. An empty commit will do.",
    `    Not a limit: "${opening(limit.sentence)}" [${limit.id}] ${WHY}`,
  ].join("\n");
}

/** GitHub keeps this line with the run, also when somebody deletes the branch. */
const annotation = (limits: ReadonlyArray<NewLimit>): string =>
  `::error title=New limit without a reason::${limits
    .map(({ file, id, sentence }) => `${id} ${file}: ${sentence}`)
    .join("\n")
    .replaceAll("%", "%25")
    .replaceAll("\n", "%0A")}`;

const recordFile = Effect.fn("recordFile")(function* (place: Place) {
  const folder = yield* orFail(
    git(place, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "Cannot find the folder of Git",
  );
  return path.join(folder.trim(), RECORD);
});

const readRecord = Effect.fn("readRecord")(function* (file: string) {
  const text = yield* attempt(`read ${file}`, () =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "",
  );
  return text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => Option.toArray(decodeRefusal(line)));
});

/** Adds the refusals that the record lacks, so that a second run of the same change counts once. The same sentence in another file counts again. */
const record = Effect.fn("record")(function* (
  place: Place,
  commit: string,
  limits: ReadonlyArray<NewLimit>,
) {
  const file = yield* recordFile(place);
  const nameOf = (one: { readonly file: string; readonly id: string }) =>
    `${one.id} ${one.file}`;
  const known = new Set((yield* readRecord(file)).map(nameOf));
  const day = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
  const lines = yield* Effect.forEach(
    limits.filter((limit) => !known.has(nameOf(limit))),
    (limit) =>
      encodeRefusal({
        day,
        commit,
        file: limit.file,
        id: limit.id,
        sentence: limit.sentence,
      }),
    { concurrency: 1 },
  ).pipe(
    Effect.mapError((error) => new LimitsError({ message: error.message })),
  );
  if (lines.length === 0) return;
  yield* attempt(`write ${file}`, () =>
    fs.appendFileSync(file, `${lines.join("\n")}\n`),
  );
});

/** Prints each refusal of this clone, and each that a commit's message called wrong. */
const showRefusals = Effect.fn("showRefusals")(function* (place: Place) {
  const refused = yield* readRecord(yield* recordFile(place));
  const messages = yield* orFail(
    git(place, "log", "--all", "-i", "--grep=Not a limit:", "--format=%B"),
    "Cannot read the commits",
  );
  const lines = passLines(messages);
  yield* Console.log(
    [
      `${String(refused.length)} sentence(s) refused in this clone, ${String(refused.filter(({ id }) => lines.has(id)).length)} of them wrongly, as a commit's message says.`,
      ...refused.map(({ commit, day, file, id, sentence }) => {
        const why = lines.get(id);
        return `${day} ${commit.slice(0, 9)} ${file}: ${sentence}${why === undefined ? "" : `\n  Not a limit: ${why}`}`;
      }),
    ].join("\n"),
  );
  return 0;
});

const readSettings = Effect.fn("readSettings")(function* (
  target: string,
  text: string,
) {
  const { answer, ...settings } = yield* orFail(
    Result.flatMap(Result.mapError(parseJsonc(text), String), (value) =>
      Result.mapError(decodeSettings(value), String),
    ),
    `${target} isn't valid`,
  );
  if (answer === undefined) return settings;
  const pattern = yield* attempt(
    `use \`answer\` in ${target}`,
    () => new RegExp(answer, "u"),
  );
  return { ...settings, answer: pattern };
});

/** Files that can hold a limit, or from which a sentence or a constant can have come. */
const CAN_HOLD = /\.(?:md|toml|py|[cm]?[jt]s)$/u;

const splitNames = (names: string): ReadonlyArray<string> =>
  names.split("\0").filter((name) => name !== "");

/** The files that hold one of these names, such as a page that they link to. */
function filesWith(
  place: Place,
  tip: string | undefined,
  names: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (names.length === 0) return [];
  const found = git(
    place,
    "grep",
    "-lzF",
    ...names.flatMap((name) => ["-e", name]),
    ...(tip === undefined ? [] : [tip]),
  );
  // `git grep` fails when no file has one.
  return splitNames(Result.getOrElse(found, () => "")).map((name) =>
    tip === undefined ? name : name.slice(tip.length + 1),
  );
}

/** Returns the exit status: 1 when a new limit stands without its reason. */
export const runLimits = Effect.fn("runLimits")(function* (
  { cwd, env }: Place,
  options: LimitsOptions,
): Effect.fn.Return<number, LimitsError | RatchetError> {
  const root = (yield* orFail(
    git({ cwd, env }, "rev-parse", "--show-toplevel"),
    "This isn't a Git repository",
  )).trim();
  const place: Place = { cwd: root, env };
  if (options.refusals) return yield* showRefusals(place);
  const head = yield* orFail(
    git(place, "rev-parse", "--verify", `${options.head ?? "HEAD"}^{commit}`),
    "There is no commit to check",
  ).pipe(Effect.map((commit) => commit.trim()));
  /** What is checked: the named commit, or else the files in the folder. */
  const tip = options.head === undefined ? undefined : head;
  const readAt = (
    revision: string | undefined,
    names: ReadonlyArray<string>,
  ) =>
    revision === undefined
      ? readNow(root, names)
      : readBefore(place, revision, names);
  const written = (yield* readAt(tip, [LIMITS_FILE])).get(LIMITS_FILE);
  if (written === undefined) {
    yield* Console.log(`No ${LIMITS_FILE}, so there is nothing to check here.`);
    return 0;
  }
  const settings = yield* readSettings(
    tip === undefined
      ? path.join(root, LIMITS_FILE)
      : `${tip.slice(0, 9)}:${LIMITS_FILE}`,
    written,
  );
  const listed = yield* orFail(
    tip === undefined
      ? listFiles(place)
      : Result.map(
          git(place, "ls-tree", "-r", "--name-only", "-z", tip),
          splitNames,
        ),
    "Cannot list the files",
  );
  const dead = findDeadGlobs(
    {
      checks: [
        { name: "texts", paths: settings.texts },
        { name: "tests", paths: settings.tests ?? [] },
      ],
    },
    listed,
  );
  if (dead.length > 0) {
    return yield* new LimitsError({
      message: `${LIMITS_FILE}: ${dead.join("; ")}`,
    });
  }

  const from = (revision: string) => git(place, "merge-base", revision, head);
  const branchStart = Result.orElse(from("origin/HEAD"), () =>
    from("origin/main"),
  );
  const base = (yield* orFail(
    options.base !== undefined
      ? from(options.base)
      : tip === undefined && isPullRequest(place)
        ? pullRequestBase(place)
        : branchStart,
    "There is no commit to compare with",
  )).trim();
  const changed = yield* orFail(
    tip === undefined
      ? changedFiles(place, base)
      : Result.map(
          git(place, "diff", "--name-only", "--no-renames", "-z", base, tip),
          splitNames,
        ),
    "Cannot list the changed files",
  );
  const edited = changed
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => CAN_HOLD.test(file));
  const editedBefore = yield* readAt(base, edited);
  const editedAfter = yield* readAt(tip, edited);
  // A limit loses its reason too when the page that it links to for that changes.
  const poorer = edited.filter(
    (file) =>
      file.endsWith(".md") &&
      losesReason(
        editedBefore.get(file) ?? "",
        editedAfter.get(file) ?? "",
        settings,
      ),
  );
  const isTest = matches(settings.tests ?? []);
  const constants = edited.filter(isTest).flatMap((file) => {
    const old = new Set(constantNames(editedBefore.get(file) ?? ""));
    return constantNames(editedAfter.get(file) ?? "").filter(
      (name) => !old.has(name),
    );
  });
  const files = [
    ...new Set([
      ...edited,
      ...filesWith(
        place,
        tip,
        poorer.map((page) => path.posix.basename(page)),
      ).filter(matches(settings.texts)),
      // A test can repeat the constant of another test.
      ...filesWith(place, tip, constants).filter(isTest),
    ]),
  ];
  const before = yield* readAt(base, files);
  const after = yield* readAt(tip, files);
  const found = findNewLimits(
    files.map((file) => ({
      file,
      before: before.get(file) ?? "",
      after: after.get(file) ?? "",
    })),
    settings,
    yield* readAt(tip, linkedPages(after)),
    yield* readAt(base, linkedPages(before)),
  );
  const lines = passLines(
    yield* orFail(
      git(place, "log", "--format=%B", `${base}..${head}`),
      "Cannot read the commits",
    ),
  );
  const refused = found.filter(({ id }) => !lines.has(id));
  const passed = found.length - refused.length;
  const note =
    passed === 0
      ? ""
      : ` A commit's message lets ${String(passed)} other sentence(s) through.`;
  if (refused.length === 0) {
    yield* Console.log(
      `PASS effect-limits: no new limit without its reason (${base.slice(0, 9)}).${note}`,
    );
    return 0;
  }
  yield* record(place, head, refused).pipe(
    // A folder that can't be written to must not hide the refusal.
    Effect.catch((error) => Console.error(`Warning: ${error.message}`)),
  );
  yield* Console.log(
    [
      `FAIL effect-limits: ${String(refused.length)} new limit(s) without a reason (${base.slice(0, 9)}).${note}`,
      ...refused.map((limit) => refusalText(limit, settings)),
      ...(settings.rule === undefined ? [] : [settings.rule]),
      ...(env["GITHUB_ACTIONS"] === "true" ? [annotation(refused)] : []),
    ].join("\n\n"),
  );
  return 1;
});
