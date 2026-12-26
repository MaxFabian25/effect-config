import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { Schema } from "effect";
import { Sandbox } from "./sandbox.ts";

/** Writes its name down each time it runs. */
export const testFile = (name: string, body = "") =>
  `import { test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
test("${name}", () => {
  appendFileSync(".git/ran", "${name}\\n");
  readFileSync("src/${name}.txt");
  ${body}
});
`;

/** src/a.txt belongs to tests/a.test.ts, and "shared" to every test. */
const SELECT = `set -euo pipefail
if ! git diff --quiet "$BASE_SHA" -- shared; then echo '{"everything":"shared changed"}'; exit; fi
names="$(git diff --name-only "$BASE_SHA" -- src tests | sed 's#^src/\\(.*\\).txt$#tests/\\1.test.ts#' | sort -u | sed 's/.*/"&"/')"
if ! git diff --quiet "$BASE_SHA" -- plants; then names="$names"$'\\n"plants"'; fi
list="$(sed '/^$/d' <<< "$names" | paste -sd, -)"
printf '[%s]' "$list"
`;

export const CONFIG = {
  files: ["tests/*.test.ts"],
  run: "bun --no-env-file test --parallel=2",
  select: "bash select.sh",
  also: { plants: "echo plants >> .git/ran; test ! -e plants/broken" },
};

export const repository = (
  bodies: Readonly<Record<string, string>> = {},
  config: object = {},
) => {
  const box = new Sandbox({
    ".effect-tests.json": JSON.stringify({ ...CONFIG, ...config }),
    "select.sh": SELECT,
    shared: "",
    "plants/list": "",
    ...Object.fromEntries(
      ["a", "b", "c"].flatMap((name) => [
        [`src/${name}.txt`, ""],
        [`tests/${name}.test.ts`, testFile(name, bodies[name])],
      ]),
    ),
  });
  box.commit();
  return box;
};

/** What a workflow passes on. Each record is the newest one until the next. */
export class Runs {
  readonly box: Sandbox;
  #records = 0;

  constructor(box: Sandbox) {
    this.box = box;
  }

  start(env: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) {
    const { box } = this;
    fs.rmSync(path.join(box.root, ".git/ran"), { force: true });
    const ran = box.cli(["tests", ...args], {
      EFFECT_TESTS_EARLIER: path.join(box.root, ".git/earlier"),
      EFFECT_TESTS_RECORD: "sandbox",
      GITHUB_STEP_SUMMARY: path.join(box.root, ".git/summary"),
      ...env,
    });
    const [, packed = ""] =
      [...ran.output.matchAll(/^effect-tests-record sandbox (\S+)$/gmu)].at(
        -1,
      ) ?? [];
    const text =
      packed === ""
        ? ""
        : gunzipSync(Buffer.from(packed, "base64")).toString("utf8");
    this.#records += 1;
    if (text !== "") {
      box.write({ [`.git/earlier/${1000 - this.#records}.json`]: text });
    }
    return {
      ...ran,
      files: box.read(".git/ran").split("\n").filter(Boolean).sort(),
      passed: text === "" ? undefined : decodeRecord(text).passed,
      record: text,
    };
  }

  push = (...args: ReadonlyArray<string>) =>
    this.start({ GITHUB_EVENT_NAME: "push" }, ...args);

  /** Another push to the pull request, which GitHub merges into `base` again. */
  pushAgain(
    base: string,
    files: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    const { box } = this;
    box.git("switch", "-q", "topic");
    box.write(files);
    const sha = box.commit();
    box.git("switch", "-q", "-C", "main", base);
    box.git("merge", "-q", "--no-ff", "--no-edit", "topic");
    const event = path.join(box.root, ".git", "event.json");
    fs.writeFileSync(
      event,
      JSON.stringify({ pull_request: { head: { sha } } }),
    );
    return {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    };
  }
}

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the tests look at one key of the record
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ passed: Schema.Array(Schema.String) })),
  { onExcessProperty: "ignore" },
);

export const A = "tests/a.test.ts";
export const B = "tests/b.test.ts";
export const C = "tests/c.test.ts";
