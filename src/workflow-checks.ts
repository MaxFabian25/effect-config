/** Works out the names of the checks that workflows add to a pull request. */
import { Predicate } from "effect";
import {
  canRun,
  evaluate,
  fillTexts,
  isKnown,
  known,
  matrixRows,
  toText,
} from "./github-expressions.ts";
import type { Scope, Value, Values } from "./github-expressions.ts";
import {
  asFields,
  defaultOf,
  LOCAL_WORKFLOW_RE,
  readEvents,
  readInputs,
  readWorkflows,
  SHARED_WORKFLOW_RE,
} from "./workflows.ts";
import type { Fields } from "./workflows.ts";

/** What GitHub calls the job for a pull request in each shared workflow. */
const SHARED_CHECKS: ReadonlyMap<string, string> = new Map([
  ["effect-verify", "Effect verify"],
  ["run-tests", "Test"],
]);

/** The events whose checks a branch can require, with what is known about a run. */
const EVENTS: ReadonlyMap<string, Values> = new Map([
  [
    "pull_request",
    new Map([
      ["event_name", [known("pull_request")]],
      ["ref", [known("refs/pull/1/merge")]],
    ]),
  ],
  ["merge_group", new Map([["event_name", [known("merge_group")]]])],
]);

/** The values that GitHub adds to the name of a job in a matrix, such as ` (linux, 24)`. */
function matrixSuffix(strategy: Fields, matrix: Values | undefined): string {
  if (matrix === undefined) return " (?)";
  if (matrix.size === 0) return "";
  // Beside other keys, `include` can add values that GitHub leaves out of the name.
  const { include, exclude: _, ...axes } = asFields(strategy["matrix"]);
  if (include !== undefined && Object.keys(axes).length > 0) return " (?)";
  const values = [...matrix.values()]
    .map(([value, ...others]) =>
      value !== undefined &&
      isKnown(value) &&
      others.length === 0 &&
      !Predicate.isObjectOrArray(value.value)
        ? toText(value.value)
        : "?",
    )
    .filter((value) => value !== "");
  return values.length === 0 ? "" : ` (${values.join(", ")})`;
}

/** GitHub cuts a name that it puts together itself to 100 characters. */
const cutName = (name: string): string =>
  name.length > 100 ? `${name.slice(0, 97)}...` : name;

const SKIPPED: ReadonlyArray<Value> = [known({ result: "skipped" })];
/** Without one of these, a job waits for each job before it to pass, however far back. */
const RUNS_ANYWAY_RE = /\b(?:always|cancelled|failure)\s*\(/iu;

/** The jobs that no run for this event starts, as the context `needs` has them. */
function findSkipped(
  jobs: Fields,
  context: Pick<Scope, "inputs">,
  github: Values,
): Values {
  const skipped = new Map<string, ReadonlyArray<Value>>();
  /** The skipped jobs, and those that come after one of them. */
  const behind = new Set<string>();
  const isBehind = (job: Fields): boolean =>
    [job["needs"]].flat().some((id) => behind.has(toText(id).toLowerCase()));
  const isSkipped = (job: Fields): boolean =>
    (isBehind(job) && !RUNS_ANYWAY_RE.test(toText(job["if"]))) ||
    // A job's `if` can't see the matrix.
    !canRun(job["if"], {
      ...context,
      matrix: undefined,
      run: { github, needs: skipped },
    });
  // A skipped job can make others skip that stand before it.
  for (let size = -1; size !== skipped.size + behind.size;) {
    size = skipped.size + behind.size;
    for (const [id, value] of Object.entries(jobs)) {
      const job = asFields(value);
      const isLeftOut = isSkipped(job);
      if (isLeftOut) skipped.set(id.toLowerCase(), SKIPPED);
      if (isLeftOut || isBehind(job)) behind.add(id.toLowerCase());
    }
  }
  return skipped;
}

/** The names of the checks, with a `?` in place of each part that nobody can tell. */
export function pullRequestChecks(
  workflowTexts: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  const workflows = readWorkflows(workflowTexts);

  const readJobs = (
    workflow: Fields,
    inputs: Values | undefined,
    github: Values,
    trail: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    const jobs = asFields(workflow["jobs"]);
    const needs = findSkipped(jobs, { inputs }, github);
    const outer: Scope = { inputs, matrix: undefined, run: { github, needs } };
    return Object.entries(jobs).flatMap(([id, value]) => {
      if (needs.has(id.toLowerCase())) return [];
      const job = asFields(value);
      // The workflow passes without this job, so nobody needs to require it.
      if (job["continue-on-error"] === true) return [];
      const strategy = asFields(job["strategy"]);
      return matrixRows(strategy, outer).flatMap((matrix) => {
        const scope: Scope = { ...outer, matrix };
        const setting = toText(job["name"]);
        const names = setting.includes("${{")
          ? fillTexts(setting, scope)
          : [cutName(`${setting || id}${matrixSuffix(strategy, matrix)}`)];
        const { uses } = job;
        if (!Predicate.isString(uses)) return names;
        const inner = readCalled(uses, job["with"], scope, github, trail);
        return names.flatMap((name) =>
          inner.map((check) => `${name} / ${check}`),
        );
      });
    });
  };

  const readCalled = (
    uses: string,
    passed: unknown,
    scope: Scope,
    github: Values,
    trail: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    const shared = SHARED_WORKFLOW_RE.exec(uses)?.[1]?.toLowerCase() ?? "";
    const file = LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? "";
    if (trail.includes(file)) return [];
    const called = workflows.get(file);
    if (called === undefined) return [SHARED_CHECKS.get(shared) ?? "?"];
    const inputs = readInputs(
      asFields(readEvents(called["on"])["workflow_call"])["inputs"],
      passed,
      scope,
      (input) => evaluate(defaultOf(input), scope),
    );
    return readJobs(called, inputs, github, [...trail, file]);
  };

  const checks = [...workflows].flatMap(([file, workflow]) =>
    Object.keys(readEvents(workflow["on"])).flatMap((event) => {
      const github = EVENTS.get(event);
      return github === undefined
        ? []
        : readJobs(workflow, undefined, github, [file]);
    }),
  );
  return [...new Set(checks)];
}
