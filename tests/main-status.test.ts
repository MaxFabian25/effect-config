import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Predicate, Schema } from "effect";
import { evaluate, readAction, readStep, readWorkflow } from "./workflow.ts";

/**
 * Runs the scripts of main-status.yml against a GitHub in memory. Every API
 * call waits for its turn, so any order of two jobs' calls can come up.
 */

type Verdict = "success" | "failure" | "cancelled" | "skipped";
const isScript = (value: unknown): value is { readonly default: Script } =>
  Predicate.hasProperty(value, "default") &&
  Predicate.isFunction(value.default);

type Queueing = "all wait" | "one waits" | "none";

interface Run {
  readonly number: number;
  readonly event: string;
  branch: string;
  displayTitle: string;
  verdict: Verdict;
  readonly reports: Array<boolean>;
  /** A waiting or dropped run has no jobs. A dropped one never gets any. */
  state: "waiting" | "testing" | "reporting" | "done" | "dropped";
  /** What GitHub lists for it, when it isn't a run with main-status.yml. */
  jobs?: ReadonlyArray<Job>;
}

interface Job {
  readonly name: string;
  readonly conclusion: string | null;
  /** 0 or null until a machine takes the job. */
  readonly runner_id: number | null;
  readonly steps?: ReadonlyArray<{
    readonly name: string;
    readonly conclusion: string;
  }>;
}

/** What GitHub says about a run. While it works, it has no conclusion. */
const CONCLUSION: Readonly<
  Record<Run["state"], (verdict: Verdict) => Verdict | null>
> = {
  waiting: () => null,
  testing: () => null,
  reporting: () => null,
  done: (verdict) => verdict,
  dropped: () => "cancelled",
};

interface Issue {
  readonly number: number;
  readonly title: string;
  readonly user: { readonly login: string };
  body: string;
  state: "open" | "closed";
}

const REPO = { owner: "owner", repo: "app" };
const BOT = "github-actions[bot]";
const reporting = readWorkflow("main-status.yml").jobs["issue"];
const coverage = readStep(
  "main-status.yml",
  "issue",
  "Report missing coverage",
);
const incident = readStep(
  "main-status.yml",
  "issue",
  "Open, update or close the issue",
);
const move = readStep(
  "main-status.yml",
  "tested",
  "Move `tested` to the commit that passed",
);
const ACTIONS = {
  issue: readAction("report-main"),
  tested: readAction("move-tested"),
};
const SCRIPTS = {
  issue: String(ACTIONS.issue.step.with?.["script"]),
  tested: String(ACTIONS.tested.step.with?.["script"]),
};

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

const nextTurn = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

/** The message that this work fails with. */
const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "it did not fail",
    (error: unknown) => String(error),
  );

type Script = (
  github: unknown,
  context: unknown,
  core: unknown,
  process: unknown,
  setTimeout: (done: () => void) => void,
  Date: new () => Date,
) => Promise<void>;

/** A repository whose commit N is tested by run N. */
class GitHub {
  readonly runs: Array<Run> = [];
  readonly issues: Array<Issue> = [];
  afterIssueUpdate?: (issue: Issue) => void;
  tested: number | undefined;
  /** Why GitHub refuses to make or move the branch, if it does. */
  refuses: string | undefined;
  /** Someone rewrote `main`, so no move of the branch is forward. */
  diverged = false;
  readonly waiting: Array<() => void> = [];
  readonly log: Array<string> = [];
  readonly summaries: Array<string> = [];
  readonly outputs = new Map<string, string>();
  branch = "main";
  diagnosticTitle = "";
  unavailableJob = "";
  runnerAvailable = false;
  failureNote = "";
  issueLabels = "";
  chosenAt = "";
  now = "2026-01-01T12:00:00Z";
  /** Of the newest issue. */
  labels: ReadonlyArray<string> = [];
  ref = "refs/heads/main";
  readonly #random: () => number;
  readonly #faults: boolean;

  constructor(random: () => number = () => 0.5, faults = false) {
    this.#random = random;
    this.#faults = faults;
  }

  open(): ReadonlyArray<Issue> {
    return this.issues.filter(
      ({ state, user }) => state === "open" && user.login === BOT,
    );
  }

  addRun(event = "push", state: Run["state"] = "testing"): Run {
    const run: Run = {
      number: this.runs.length + 1,
      event,
      branch: this.branch,
      displayTitle: "CI",
      verdict: "success",
      reports: [],
      state,
    };
    this.runs.push(run);
    return run;
  }

  /** Runs one job's script to its end. */
  async execute(
    job: keyof typeof SCRIPTS,
    run: Run,
    results: Readonly<
      Record<
        string,
        {
          readonly result: string;
          readonly outputs?: Readonly<Record<string, string>>;
        }
      >
    > = {
      verify: { result: run.verdict },
    },
  ): Promise<void> {
    let faults = this.#faults ? 3 : 0;
    const call = async <A>(effect: () => A): Promise<{ data: A }> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.waiting.push(resolve);
      await promise;
      const roll = this.#random();
      if (faults > 0 && roll < 0.04) {
        faults -= 1;
        // Half of these lose only the answer.
        if (roll < 0.02) effect();
        throw httpError(502, "Bad gateway");
      }
      return { data: effect() };
    };
    const issue = (number: number) => {
      const found = this.issues.find((item) => item.number === number);
      if (found === undefined) throw httpError(404, "no such issue");
      return found;
    };
    const commit = (sha: string) => Number(sha.replace("commit", ""));
    const github = {
      paginate: async (
        list: (options: unknown) => Promise<{ data: unknown }>,
        options: unknown,
      ) => {
        const { data } = await list(options);
        return Predicate.hasProperty(data, "jobs") ? data.jobs : data;
      },
      rest: {
        actions: {
          getWorkflowRun: () =>
            call(() => ({ workflow_id: 7, run_number: run.number })),
          listWorkflowRuns: ({
            branch,
            page = 1,
            per_page = 30,
          }: {
            branch?: string;
            page?: number;
            per_page?: number;
          }) =>
            call(() => ({
              workflow_runs: this.runs
                .filter((item) => !branch || item.branch === branch)
                .reverse()
                .slice(
                  (page - 1) * per_page,
                  Math.min(page * per_page, branch ? 1000 : Infinity),
                )
                .map((item) => ({
                  id: item.number,
                  run_number: item.number,
                  head_branch: item.branch,
                  display_title: item.displayTitle,
                  event: item.event,
                  conclusion: CONCLUSION[item.state](item.verdict),
                })),
            })),
          listJobsForWorkflowRun: ({
            run_id,
            filter,
          }: {
            run_id: number;
            filter?: string;
          }) =>
            call(() => {
              const other = this.runs[run_id - 1];
              if (other?.jobs) {
                return { total_count: other.jobs.length, jobs: other.jobs };
              }
              if (
                !other ||
                other.state === "waiting" ||
                other.state === "dropped"
              ) {
                return { total_count: 0, jobs: [] };
              }
              const reports =
                filter === "all" ? other.reports : other.reports.slice(-1);
              const jobs = [
                { name: "Linux" },
                ...reports.map((reported) => ({
                  name: `status / ${reporting?.name}`,
                  steps: [
                    {
                      name: incident.name,
                      conclusion: reported ? "success" : "skipped",
                    },
                  ],
                })),
              ];
              return { total_count: jobs.length, jobs };
            }),
        },
        issues: {
          listForRepo: () =>
            call(() =>
              this.issues
                .filter(({ state }) => state === "open")
                // GitHub lists the newest first.
                .reverse()
                .map((item) => ({ ...item })),
            ),
          create: ({
            body,
            labels,
            title,
          }: {
            body: string;
            labels: ReadonlyArray<string>;
            title: string;
          }) =>
            call(() => {
              this.labels = labels;
              const number = this.issues.length + 1;
              const user = { login: BOT };
              this.issues.push({ number, title, user, body, state: "open" });
            }),
          createComment: () => call(() => undefined),
          get: ({ issue_number }: { issue_number: number }) =>
            call(() => ({ ...issue(issue_number) })),
          update: (change: {
            issue_number: number;
            body?: string;
            state?: Issue["state"];
          }) =>
            call(() => {
              const found = issue(change.issue_number);
              if (change.body !== undefined) found.body = change.body;
              if (change.state !== undefined) found.state = change.state;
              this.afterIssueUpdate?.(found);
            }),
        },
        git: {
          updateRef: ({ force, sha }: { force: boolean; sha: string }) =>
            call(() => {
              if (this.tested === undefined) {
                throw httpError(422, "Reference does not exist");
              }
              if (this.refuses !== undefined) {
                throw httpError(403, this.refuses);
              }
              if (!force && commit(sha) < this.tested) {
                throw httpError(422, "Update is not a fast forward");
              }
              this.tested = commit(sha);
            }),
          getRef: () =>
            call(() => {
              if (this.tested === undefined) throw httpError(404, "none");
              return { object: { sha: `commit${this.tested}` } };
            }),
          createRef: ({ sha }: { sha: string }) =>
            call(() => {
              if (this.tested !== undefined) throw httpError(422, "exists");
              if (this.refuses !== undefined) {
                throw httpError(403, this.refuses);
              }
              this.tested = commit(sha);
            }),
        },
        repos: {
          compareCommits: (pair: { base: string; head: string }) =>
            call(() => {
              if (this.diverged) return { status: "diverged" };
              const by = commit(pair.head) - commit(pair.base);
              return {
                status: by > 0 ? "ahead" : by < 0 ? "behind" : "identical",
              };
            }),
          getCommit: () => call(() => ({ sha: `commit${this.runs.length}` })),
        },
      },
    };
    const context = {
      repo: REPO,
      eventName: run.event,
      ref: this.ref,
      runId: run.number,
      sha: `commit${run.number}`,
      serverUrl: "https://example.com",
      workflow: "CI",
    };
    const outputs: Record<string, string> = {};
    const core = {
      info: (line: string) => this.log.push(line),
      summary: {
        addRaw: (text: string) => ({
          write: async () => {
            this.summaries.push(text);
          },
        }),
      },
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
        this.outputs.set(name, value);
      },
    };
    const env = {
      RESULTS: JSON.stringify(results),
      BRANCH: this.branch,
      DIAGNOSTIC_TITLE: this.diagnosticTitle,
      UNAVAILABLE_JOB: this.unavailableJob,
      FAILURE_NOTE: this.failureNote,
      ISSUE_LABELS: this.issueLabels,
      CHOSEN_AT: this.chosenAt,
    };
    const execute = async (code: string) => {
      const { now } = this;
      class Clock extends Date {
        constructor() {
          super(now);
        }
      }
      const source = `export default async (github, context, core, process, setTimeout, Date) => {${code}\n}`;
      const loaded: unknown = await import(
        `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
      );
      if (!isScript(loaded)) throw new Error("the script did not load");
      const wait = (done: () => void) => {
        this.waiting.push(done);
      };
      await loaded.default(github, context, core, { env }, wait, Clock);
    };
    if (job === "issue") {
      const inputs = {
        "unavailable-job": this.unavailableJob,
        "runner-available": this.runnerAvailable,
      };
      if (evaluate(coverage.if ?? "true", { inputs }) === "true") {
        await execute(String(coverage.with?.["script"]));
      }
      const steps = { [coverage.id ?? ""]: { outputs } };
      if (evaluate(incident.if ?? "true", { steps }) !== "true") {
        run.reports.push(false);
        return;
      }
    }
    await execute(SCRIPTS[job]);
    if (job === "issue") run.reports.push(true);
  }

  /** Answers the calls in the order they came, or in the one that `pick` chooses. */
  async settle(
    work: Promise<unknown>,
    pick: (waiting: number) => number = () => 0,
  ): Promise<void> {
    let finished = false;
    const end = work.finally(() => {
      finished = true;
    });
    end.catch(() => undefined);
    while (!finished) {
      this.waiting.splice(pick(this.waiting.length), 1)[0]?.();
      await nextTurn();
    }
    await end;
  }
}

/** A seeded generator, so a failing round can be repeated. */
function seeded(seed: number): () => number {
  let state = seed + 0x6d2b79f5;
  return () => {
    state = Math.imul(state ^ (state >>> 15), state | 1);
    state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
    return ((state ^ (state >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One random history of `main`. Returns what is wrong at its end. */
async function simulate(
  queueing: Queueing,
  seed: number,
): Promise<string | undefined> {
  const random = seeded(seed * 7919);
  const pick = <A>(items: ReadonlyArray<A>): A | undefined =>
    items[Math.floor(random() * items.length)];
  const github = new GitHub(random, true);
  const total = 2 + Math.floor(random() * 4);
  let reruns = 2;
  let active = 0;
  let queue: Array<Run> = [];
  const jobs: Array<Promise<void>> = [];

  const startNext = () => {
    while (queue.length > 0 && (queueing === "none" || active === 0)) {
      const run = queue.shift();
      if (run === undefined) return;
      active += 1;
      jobs.push(
        github.execute("issue", run).finally(() => {
          active -= 1;
          run.state = "done";
          startNext();
        }),
      );
    }
  };
  for (let step = 0; step < 4000; step += 1) {
    const waiting = github.runs.filter(({ state }) => state === "waiting");
    const testing = github.runs.filter(({ state }) => state === "testing");
    const done = github.runs.filter(({ state }) => state === "done");
    const moves: Array<() => void> = [];
    if (github.runs.length < total) {
      moves.push(() => github.addRun("push", "waiting"));
    }
    const next = pick(waiting);
    if (next !== undefined) {
      moves.push(() => {
        next.state = random() < 0.7 ? "testing" : "dropped";
      });
    }
    const ending = pick(testing);
    if (ending !== undefined) {
      moves.push(() => {
        ending.verdict = pick(["success", "failure", "cancelled"]) ?? "success";
        ending.state = "reporting";
        // GitHub's default drops the waiting job when another one joins.
        if (queueing === "one waits" && active > 0) {
          for (const dropped of queue) dropped.state = "done";
          queue = [];
        }
        queue.push(ending);
        startNext();
      });
    }
    const again = pick(done);
    if (again !== undefined && reruns > 0) {
      moves.push(() => {
        reruns -= 1;
        again.state = "testing";
      });
    }
    if (github.waiting.length > 0) {
      const index = Math.floor(random() * github.waiting.length);
      const answer = () => github.waiting.splice(index, 1)[0]?.();
      moves.push(answer, answer, answer);
    }
    const move = pick(moves);
    if (move === undefined) break;
    move();
    await nextTurn();
  }
  await Promise.all(jobs);

  const newest = github.runs.findLast(({ state }) => state !== "dropped");
  const open = github.open();
  if (newest === undefined) return undefined;
  const says = newest.verdict === "success" ? 0 : 1;
  if (open.length !== says) {
    return `seed ${seed}: the newest run ended in ${newest.verdict} with ${open.length} open issues`;
  }
  if (
    says === 1 &&
    open[0]?.body.includes(`commit${newest.number}:`) !== true
  ) {
    return `seed ${seed}: the issue names an older run`;
  }
  return undefined;
}

async function rounds(queueing: Queueing): Promise<ReadonlyArray<string>> {
  const wrong: Array<string> = [];
  for (let seed = 1; seed <= 1500; seed += 1) {
    const problem = await simulate(queueing, seed);
    if (problem !== undefined) wrong.push(problem);
  }
  return wrong;
}

/** What the workflow's concurrency block means for jobs that wait. */
function configuredQueueing(): Queueing {
  const concurrency =
    readWorkflow("main-status.yml").jobs["issue"]?.concurrency;
  if (concurrency === undefined) return "none";
  return concurrency["queue"] === "max" ? "all wait" : "one waits";
}

describe("the issue about a failing main", () => {
  test("one is open exactly while the newest run fails, in any order of events", async () => {
    expect(await rounds(configuredQueueing())).toEqual([]);
  }, 60_000);

  test("the simulation finds what goes wrong with the other two ways to queue", async () => {
    expect(await rounds("one waits")).not.toEqual([]);
    expect(await rounds("none")).not.toEqual([]);
  }, 60_000);

  test("a daily retry reuses the issue that a passing push just closed", async () => {
    const github = new GitHub();
    const first = github.addRun();
    first.verdict = "failure";
    await github.settle(github.execute("issue", first));

    const daily = github.addRun("schedule");
    daily.verdict = "failure";
    github.afterIssueUpdate = (issue) => {
      delete github.afterIssueUpdate;
      // The push had already read the old body. It closes the issue before the daily run retries.
      issue.state = "closed";
      throw httpError(502, "Lost the answer to the daily update");
    };
    await github.settle(github.execute("issue", daily));
    expect(github.issues).toHaveLength(1);
    expect(github.open()[0]?.body).toContain(`commit${daily.number}:`);
  });

  // effect-verify.yml reports inside the job that tests, so nothing makes two reports wait for each other.
  test.each<[string, boolean, "older" | "newer", Verdict, Verdict, number]>([
    [
      "a push passes and the daily run fails",
      true,
      "older",
      "success",
      "failure",
      1,
    ],
    [
      "a push passes and a newer full run fails",
      true,
      "newer",
      "success",
      "failure",
      1,
    ],
    [
      "a push passes and the daily run finds the first failure",
      false,
      "older",
      "success",
      "failure",
      1,
    ],
    ["both fail, and an issue is open", true, "older", "failure", "failure", 1],
    [
      "both fail, and no issue is open",
      false,
      "older",
      "failure",
      "failure",
      1,
    ],
    ["both pass", true, "older", "success", "success", 0],
  ])(
    "when two runs report at once, every order of their calls ends right: %s",
    async (_, known, daily, push, full, open) => {
      for (let seed = 1; seed <= 400; seed += 1) {
        const random = seeded(seed * 7919);
        const github = new GitHub(random, seed % 2 === 0);
        if (known) {
          github.now = "2026-01-01T10:00:00Z";
          const first = github.addRun();
          first.verdict = "failure";
          await github.settle(github.execute("issue", first));
        }
        github.now = "2026-01-01T12:00:00Z";
        github.chosenAt = "2026-01-01T11:00:00Z";
        const events = ["schedule", "push"];
        if (daily === "newer") events.reverse();
        const runs = events.map((event) => github.addRun(event));
        for (const run of runs) {
          run.verdict = run.event === "push" ? push : full;
        }
        await github.settle(
          Promise.all(runs.map((run) => github.execute("issue", run))),
          (waiting) => Math.floor(random() * waiting),
        );
        const left = github.open();
        expect(left, `seed ${seed}`).toHaveLength(open);
        for (const { body } of left) {
          const failed = runs.filter(({ verdict }) => verdict === "failure");
          expect(
            failed.some(({ number }) => body.includes(`commit${number}:`)),
            `seed ${seed}: ${body}`,
          ).toBe(true);
        }
      }
    },
    60_000,
  );

  test("names every job that did not pass, and counts a skipped one", async () => {
    const github = new GitHub();
    await github.settle(
      github.execute("issue", github.addRun(), {
        verify: { result: "success" },
        rust: { result: "skipped" },
        browser: { result: "cancelled" },
      }),
    );
    const [issue] = github.open();
    expect(issue?.title).toBe("CI fails on main");
    expect(issue?.body).toContain("- rust: skipped\n- browser: cancelled");
    expect(issue?.body).toContain(
      "https://example.com/owner/app/actions/runs/1",
    );
    expect(issue?.body).not.toContain("verify");
  });

  test.each([
    ["", []],
    ["urgent, from-ci ,", ["urgent", "from-ci"]],
  ])("gives a new issue the labels in %j", async (labels, expected) => {
    const github = new GitHub();
    github.issueLabels = labels;
    const run = github.addRun();
    run.verdict = "failure";
    await github.settle(github.execute("issue", run));
    expect(github.open()).toHaveLength(1);
    expect(github.labels).toEqual(expected);
  });

  const LEFT_TESTED = "This report left `tested` where it was.";
  const LIVE =
    "When only `deploy-check` failed, this commit may already be live.";
  test.each([
    ["the default", "", LEFT_TESTED],
    ["the default for a blank note", " \n", LEFT_TESTED],
    ["the note of the repository", LIVE, LIVE],
    ["a note with blank space around it", ` ${LIVE}\n`, LIVE],
    ["a note with quotes and placeholders", '`${sha}` "$&"', '`${sha}` "$&"'],
  ])("says what a failure means with %s", async (_, note, sentence) => {
    const github = new GitHub();
    github.failureNote = note;
    for (const _step of ["opens the issue", "updates it"]) {
      const run = github.addRun();
      run.verdict = "failure";
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(1);
      expect(github.open()[0]?.body.split("\n").at(-1)).toBe(
        `${sentence} Repair \`main\` before other work. Also add the check that would have caught this before the merge, where one could, in the same pull request. If the code is not at fault, run the failed jobs again. The next run that passes closes this issue.`,
      );
    }
  });

  test.each([
    ["people opened", "someone", "<!-- main-status: CI -->\nlook at this"],
    ["another workflow of the bot opened", BOT, "Update the dependencies"],
  ])("leaves issues alone that %s", async (_, login, body) => {
    const github = new GitHub();
    github.issues.push({
      number: 1,
      title: "?",
      user: { login },
      body,
      state: "open",
    });
    await github.settle(github.execute("issue", github.addRun()));
    expect(github.issues[0]?.state).toBe("open");
  });

  test("a newer run that only a pull request started does not silence main", async () => {
    const github = new GitHub();
    const run = github.addRun();
    run.verdict = "failure";
    github.addRun("pull_request");
    await github.settle(github.execute("issue", run));
    expect(github.open()).toHaveLength(1);
  });

  test.each([
    ["schedule", "failure", "2026-01-01T11:00:00Z", true],
    ["workflow_dispatch", "failure", "2026-01-01T11:00:00Z", true],
    // The newer push has the changes of this one and what affects them.
    ["push", "failure", "2026-01-01T11:00:00Z", false],
    ["schedule", "cancelled", "2026-01-01T11:00:00Z", false],
    // Where each push runs everything, the newer one finds the same failure.
    ["schedule", "failure", "", false],
  ] as const)(
    "a %s that ends with %s (chosen at %j) speaks beside a newer push: %s",
    async (event, verdict, chosenAt, speaks) => {
      const github = new GitHub();
      github.chosenAt = chosenAt;
      const run = github.addRun(event);
      run.verdict = verdict;
      github.addRun();
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(speaks ? 1 : 0);
    },
  );

  test.each([
    ["before the newest failure was known leaves the issue open", "12:09", 1],
    ["afterwards closes it", "12:11", 0],
  ])("a push that chose its tests %s", async (_, time, open) => {
    const github = new GitHub();
    for (const now of ["12:00", "12:10"]) {
      github.now = `2026-01-01T${now}:00Z`;
      const failed = github.addRun();
      failed.verdict = "failure";
      await github.settle(github.execute("issue", failed));
    }
    expect(github.open()).toHaveLength(1);
    github.chosenAt = `2026-01-01T${time}:00Z`;
    await github.settle(github.execute("issue", github.addRun()));
    expect(github.open()).toHaveLength(open);
  });

  test("a scheduled run that left everything out reports nothing and moves nothing", async () => {
    const github = new GitHub();
    const byHand = github.addRun("workflow_dispatch");
    byHand.verdict = "failure";
    await github.settle(github.execute("issue", byHand));
    const scheduled = github.addRun("schedule");
    // GitHub calls the job of a shared workflow a success when only some of its jobs were skipped.
    for (const result of ["success", "failure"]) {
      const results = {
        verify: { result: "success", outputs: { "already-tested": "true" } },
        other: { result },
      };
      await github.settle(github.execute("issue", scheduled, results));
      await github.settle(github.execute("tested", scheduled, results));
      expect(github.open()).toHaveLength(1);
      expect(github.open()[0]?.body).toContain("/runs/1");
      expect(github.tested).toBeUndefined();
    }
    const results = {
      verify: { result: "success", outputs: { "already-tested": "false" } },
    };
    await github.settle(github.execute("issue", scheduled, results));
    await github.settle(github.execute("tested", scheduled, results));
    expect(github.open()).toEqual([]);
    expect(github.tested).toBe(2);
  });

  test("each job that looks for a full run has the name that the report goes by", () => {
    const readme = fs.readFileSync(
      path.resolve(import.meta.dirname, "../README.md"),
      "utf8",
    );
    const example = /\n {2}today:\n(?: {4}#.*\n)* {4}name: (.+)\n/u.exec(
      readme,
    )?.[1];
    const { name } = readWorkflow("effect-verify.yml").jobs["today"] ?? {};
    expect(LOOK).toBe(`verify / ${name}`);
    expect(example).toBe(name);
  });

  const LOOK = "verify / Look for a full run today";
  const ON_MAIN = "verify / Effect verify on main";
  test.each([
    ["still looks for one", [[LOOK, null, 5]], true],
    [
      "found one",
      [
        [LOOK, "success", 5],
        [ON_MAIN, "skipped", 0],
      ],
      true,
    ],
    [
      "found none and tests everything",
      [
        [LOOK, "success", 5],
        [ON_MAIN, null, 6],
      ],
      false,
    ],
  ] as const)(
    "a full run by hand reports when the newer scheduled run %s: %#",
    async (_, listed, reports) => {
      const github = new GitHub();
      const byHand = github.addRun("workflow_dispatch");
      byHand.verdict = "failure";
      github.addRun("schedule").jobs = listed.map(
        ([name, conclusion, runner_id]) => ({ name, conclusion, runner_id }),
      );
      await github.settle(github.execute("issue", byHand));
      expect(github.open()).toHaveLength(reports ? 1 : 0);
    },
  );

  test("a scheduled run whose report did nothing leaves the full run by hand in charge beside a job that may lack a runner", async () => {
    const github = new GitHub();
    github.unavailableJob = "ios";
    const byHand = github.addRun("workflow_dispatch");
    byHand.verdict = "failure";
    const reported = {
      name: `main / ${reporting?.name}`,
      conclusion: "success",
      runner_id: 7,
      steps: [{ name: incident.name ?? "", conclusion: "success" }],
    };
    const scheduled = github.addRun("schedule");
    const found = { name: LOOK, conclusion: "success", runner_id: 5 };
    scheduled.jobs = [
      found,
      { name: ON_MAIN, conclusion: "skipped", runner_id: 0 },
      reported,
    ];
    await github.settle(github.execute("issue", byHand));
    expect(github.open()).toHaveLength(1);

    const next = github.addRun("workflow_dispatch");
    github.addRun("schedule").jobs = [
      found,
      { name: ON_MAIN, conclusion: "success", runner_id: 6 },
      reported,
    ];
    await github.settle(github.execute("issue", next));
    // The newer run tested everything, so it decides about the issue.
    expect(github.open()).toHaveLength(1);
  });

  test("a diagnostic dispatch cannot hide a failure or its recovery", async () => {
    const github = new GitHub();
    github.diagnosticTitle = "Arch diagnostic";
    const failed = github.addRun();
    failed.verdict = "failure";
    github.addRun("workflow_dispatch").displayTitle = "Arch diagnostic";
    await github.settle(github.execute("issue", failed));
    expect(github.open()).toHaveLength(1);

    const passed = github.addRun("workflow_dispatch");
    github.addRun("workflow_dispatch").displayTitle = "Arch diagnostic";
    await github.settle(github.execute("issue", passed));
    expect(github.open()).toEqual([]);
  });

  test.each([
    ["push", "Arch diagnostic", "Arch diagnostic"],
    ["schedule", "Arch diagnostic", "Arch diagnostic"],
    ["workflow_dispatch", "arch diagnostic", "Arch diagnostic"],
    ["workflow_dispatch", "Arch diagnostic extra", "Arch diagnostic"],
    ["workflow_dispatch", "Arch diagnostic", ""],
    ["workflow_dispatch", "", ""],
  ])(
    "a newer %s titled %j reports with diagnostic-title %j",
    async (event, displayTitle, diagnosticTitle) => {
      const github = new GitHub();
      github.diagnosticTitle = diagnosticTitle;
      const failed = github.addRun();
      failed.verdict = "failure";
      github.addRun(event).displayTitle = displayTitle;
      await github.settle(github.execute("issue", failed));
      expect(github.open()).toEqual([]);
    },
  );

  test("a newer full run still reports beyond GitHub's branch search limit", async () => {
    const github = new GitHub();
    const failed = github.addRun();
    failed.verdict = "failure";
    github.addRun("workflow_dispatch");
    for (let i = 0; i < 1000; i++) github.addRun("pull_request");
    await github.settle(github.execute("issue", failed));
    expect(github.open()).toEqual([]);
  });

  test("a newer dispatch on another branch cannot silence main", async () => {
    const github = new GitHub();
    const failed = github.addRun();
    failed.verdict = "failure";
    github.addRun("workflow_dispatch").branch = "Main";
    await github.settle(github.execute("issue", failed));
    expect(github.open()).toHaveLength(1);
  });

  test.each(["waiting", "dropped"] as const)(
    "a newer run that is %s does not silence main",
    async (state) => {
      const github = new GitHub();
      const run = github.addRun();
      run.verdict = "failure";
      github.addRun("push", state);
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(1);
    },
  );

  const own = readWorkflow("effect-verify.yml").jobs;
  const tests = `verify / ${own["main"]?.name}`;
  const reports = `verify / ${own["issue"]?.name}`;
  test.each([
    ["waits for a machine", 1, [[tests, null, 0]]],
    [
      "was cancelled while it waited for a machine",
      1,
      [
        [tests, "cancelled", 0],
        [reports, "cancelled", 0],
      ],
    ],
    ["is testing", 0, [[tests, null, 5]]],
    ["was cancelled in its tests", 0, [[tests, "cancelled", 5]]],
    [
      "never got a machine and reports that",
      0,
      [
        [tests, "cancelled", 0],
        [reports, null, 5],
      ],
    ],
  ] as const)(
    "beside a newer run of effect-verify.yml that %s, a failure leaves %i issues",
    async (_, open, jobs) => {
      const github = new GitHub();
      const run = github.addRun();
      run.verdict = "failure";
      github.addRun("workflow_dispatch").jobs = [
        // The job for pull requests, which GitHub lists as skipped.
        {
          name: "verify / Effect verify",
          conclusion: "skipped",
          runner_id: null,
        },
        ...jobs.map(([name, conclusion, runner_id]) => ({
          name,
          conclusion,
          runner_id,
        })),
      ];
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(open);
    },
  );

  const report = own["main"]?.steps?.find(({ id }) => id === "report");
  const ownReport = Schema.decodeUnknownSync(Schema.String, {
    onExcessProperty: "error",
  })(report?.with?.["results"]);
  const decodeResults = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Record(Schema.String, Schema.Struct({ result: Schema.String })),
    ),
    { onExcessProperty: "error" },
  );
  interface AfterTests {
    readonly setup: Verdict;
    readonly check: Verdict;
    readonly before?: Verdict;
    readonly needed?: string;
  }
  /** What GitHub makes of the results when the job stands like this. */
  const readResults = (
    status: Verdict,
    { before, check, needed, setup }: AfterTests,
    command = "check",
    name = 'Check "Blood"',
  ) =>
    decodeResults(
      ownReport.replaceAll(/\$\{\{.*?\}\}/gu, (expression) =>
        evaluate(expression, {
          inputs: {
            "after-tests-command": command,
            "after-tests-name": name,
          },
          job: { status },
          steps: {
            "after-tests-setup": {
              outcome: setup,
              outputs: { before: before ?? "", needed: needed ?? "" },
            },
            "after-tests": { outcome: check },
          },
        }),
      ),
    );
  const TESTS = "- verify: failure";
  const CHECK = '- Check "Blood": failure';
  const [passed, failed, left, stopped] = [
    "success",
    "failure",
    "skipped",
    "cancelled",
  ] as const;
  test.each<[string, Verdict, AfterTests, ReadonlyArray<string>]>([
    [
      "only the tests",
      failed,
      { setup: passed, check: passed, before: failed },
      [TESTS],
    ],
    [
      "the tests, and the check had nothing to do",
      failed,
      { setup: passed, check: left, before: failed, needed: "false" },
      [TESTS],
    ],
    [
      "only the check",
      failed,
      { setup: passed, check: failed, before: passed },
      [CHECK],
    ],
    [
      "only the setup of the check",
      failed,
      { setup: failed, check: left, before: passed },
      [CHECK],
    ],
    [
      "both",
      failed,
      { setup: passed, check: failed, before: failed },
      [TESTS, CHECK],
    ],
    [
      "the packages before both",
      failed,
      { setup: left, check: left },
      [TESTS, '- Check "Blood": skipped'],
    ],
    [
      "the setup of the check before it wrote a word",
      failed,
      { setup: failed, check: left },
      [TESTS, CHECK],
    ],
    [
      "nothing, and somebody stopped the check",
      stopped,
      { setup: passed, check: stopped, before: passed },
      ["- verify: cancelled", '- Check "Blood": cancelled'],
    ],
    [
      "a step after a check that passed",
      failed,
      { setup: passed, check: passed, before: passed },
      [TESTS],
    ],
    ["nothing", passed, { setup: passed, check: passed, before: passed }, []],
    [
      "nothing, and the check had nothing to do",
      passed,
      { setup: passed, check: left, before: passed, needed: "false" },
      [],
    ],
  ])(
    "the issue names what failed when it was %s",
    async (_, status, afterTests, expected) => {
      const github = new GitHub();
      const results = readResults(status, afterTests);
      await github.settle(github.execute("issue", github.addRun(), results));
      const lines = github
        .open()
        .flatMap(({ body }) => body.split("\n"))
        .filter((line) => line.startsWith("- "));
      expect(lines).toEqual(expected);
    },
  );

  test("a check with the name of the tests hides no failure of theirs", () => {
    const both = { setup: passed, check: passed, before: failed };
    expect(readResults(failed, both, "check", "verify")).toEqual({
      verify: { result: "failure" },
      "verify (after tests)": { result: "success" },
    });
    expect(
      readResults(failed, { setup: left, check: left }, "", "verify"),
    ).toMatchObject({ verify: { result: "failure" } });
  });

  test.each(["success", "failure"] as const)(
    "without a check after the tests, %s is the only result that counts",
    async (status) => {
      const github = new GitHub();
      const results = readResults(status, { setup: left, check: left }, "");
      await github.settle(github.execute("issue", github.addRun(), results));
      const open = github.open();
      expect(open).toHaveLength(status === "success" ? 0 : 1);
      for (const { body } of open) expect(body).not.toContain("Blood");
    },
  );

  test("an older pass leaves the issue of a newer run whose main-status.yml reported", async () => {
    const github = new GitHub();
    const [older, newer] = [github.addRun(), github.addRun()];
    newer.verdict = "failure";
    await github.settle(github.execute("issue", newer));
    newer.jobs = [
      { name: tests, conclusion: "cancelled", runner_id: 0 },
      {
        name: `main / ${reporting?.name}`,
        conclusion: "success",
        runner_id: 5,
      },
    ];
    await github.settle(github.execute("issue", older));
    expect(github.open()).toHaveLength(1);
  });

  test("a newer run that was cancelled while it tested speaks for main", async () => {
    const github = new GitHub();
    const [older, newer] = [github.addRun(), github.addRun()];
    newer.verdict = "cancelled";
    await github.settle(github.execute("issue", newer));
    newer.state = "done";
    await github.settle(github.execute("issue", older));
    expect(github.open()[0]?.body).toContain("commit2:");
  });

  test("results without a job are a mistake in the caller, not a pass", async () => {
    const github = new GitHub();
    const work = github.settle(github.execute("issue", github.addRun(), {}));
    expect(await failure(work)).toContain("toJSON(needs)");
  });
});

describe("a job with no runner", () => {
  const success = { result: "success" };
  const skipped = { result: "skipped" };
  const partial = { linux: success, "ios-build": skipped };

  test.each(["first", "last"])(
    "keeps the previous verdict when a newer partial run reports %s",
    async (order) => {
      const github = new GitHub();
      github.unavailableJob = "ios-build";
      for (const result of ["failure", "success"] as const) {
        const decisive = github.addRun();
        const newer = github.addRun("workflow_dispatch");
        const report = () =>
          github.settle(github.execute("issue", newer, partial));
        if (order === "first") await report();
        github.runnerAvailable = result === "success";
        await github.settle(
          github.execute("issue", decisive, {
            linux: { result },
            "ios-build": result === "success" ? success : skipped,
          }),
        );
        github.runnerAvailable = false;
        if (order === "last") await report();
        if (result === "failure") {
          expect(github.open()[0]?.body).toContain("commit1:");
        } else {
          expect(github.open()).toHaveLength(0);
        }
      }
      expect(github.summaries).toHaveLength(2);
    },
  );

  test.each(["failure", "success"] as const)(
    "a late report respects a newer %s across a partial run",
    async (result) => {
      const github = new GitHub();
      github.unavailableJob = "ios-build";
      const oldest = github.addRun();
      const decisive = github.addRun();
      const newest = github.addRun("workflow_dispatch");
      await github.settle(github.execute("issue", newest, partial));
      await github.settle(
        github.execute("issue", decisive, {
          linux: { result },
          "ios-build": result === "success" ? success : skipped,
        }),
      );
      oldest.verdict = result === "success" ? "failure" : "success";
      await github.settle(github.execute("issue", oldest));
      if (result === "failure") {
        expect(github.open()[0]?.body).toContain("commit2:");
      } else {
        expect(github.open()).toHaveLength(0);
      }
    },
  );

  test("a configured runner makes the same skipped job a failure", async () => {
    const github = new GitHub();
    github.unavailableJob = "ios-build";
    github.runnerAvailable = true;
    await github.settle(github.execute("issue", github.addRun(), partial));
    expect(github.open()[0]?.body).toContain("- ios-build: skipped");
    expect(github.summaries).toEqual([]);
  });

  test("a partial rerun preserves the last full result of that run", async () => {
    const github = new GitHub();
    github.unavailableJob = "ios-build";
    const older = github.addRun();
    const newer = github.addRun();
    older.verdict = "failure";
    github.runnerAvailable = true;
    await github.settle(
      github.execute("issue", newer, { linux: success, "ios-build": success }),
    );
    github.runnerAvailable = false;
    await github.settle(github.execute("issue", newer, partial));
    await github.settle(github.execute("issue", older));
    expect(github.issues).toEqual([]);
    expect(github.summaries).toHaveLength(1);
  });

  test.each(["push", "workflow_dispatch"])(
    "shows missing coverage even after a newer %s starts",
    async (event) => {
      const github = new GitHub();
      github.unavailableJob = "ios-build";
      const run = github.addRun();
      github.addRun(event);
      await github.settle(github.execute("issue", run, partial));
      expect(github.summaries).toHaveLength(1);
      expect(github.summaries[0]).toContain("`ios-build`");
      expect(github.issues).toEqual([]);
    },
  );

  test("names the missing coverage without opening an issue or moving tested", async () => {
    const github = new GitHub();
    github.unavailableJob = "ios-build";
    await github.settle(github.execute("tested", github.addRun()));
    const run = github.addRun();
    await github.settle(github.execute("issue", run, partial));
    await github.settle(github.execute("tested", run, partial));
    expect(github.issues).toEqual([]);
    expect(github.summaries).toHaveLength(1);
    expect(github.summaries[0]).toMatch(/incomplete coverage/i);
    expect(github.summaries[0]).toContain("`ios-build`");
    expect(github.summaries[0]).toContain("runner");
    expect(github.log).not.toContain("main passes.");
    expect(github.outputs.get("tested")).toBe("false");
    expect(github.tested).toBe(1);
  });

  test("keeps a real failure unchanged until a full run passes", async () => {
    const github = new GitHub();
    github.unavailableJob = "ios-build";
    await github.settle(
      github.execute("issue", github.addRun(), {
        ...partial,
        linux: { result: "failure" },
      }),
    );
    const body = github.open()[0]?.body;
    expect(body).toContain("- linux: failure");
    expect(body).toContain("- ios-build: skipped");
    await github.settle(
      github.execute("issue", github.addRun(), { ...partial, lint: success }),
    );
    expect(github.open()).toHaveLength(1);
    expect(github.open()[0]?.body).toBe(body);

    const run = github.addRun("workflow_dispatch");
    const full = { linux: success, "ios-build": success };
    await github.settle(github.execute("issue", run, full));
    await github.settle(github.execute("tested", run, full));
    expect(github.open()).toEqual([]);
    expect(github.outputs.get("tested")).toBe("true");
    expect(github.tested).toBe(3);
  });

  test.each([
    ["", partial],
    ["", { linux: success, "": skipped }],
    ["ios build", { linux: success, "ios build": skipped }],
    ["iOS-build", partial],
    ["linux", partial],
    ["ios-build", { "ios-build": skipped }],
    ["ios-build", { ...partial, lint: skipped }],
    ["ios-build", { ...partial, lint: { result: "failure" } }],
    ["ios-build", { ...partial, lint: { result: "cancelled" } }],
    ["ios-build", { linux: success, "ios-build": { result: "failure" } }],
    ["ios-build", { linux: success, "ios-build": { result: "cancelled" } }],
  ] as const)(
    "reports a failure with unavailable-job %j and %j",
    async (name, results) => {
      const github = new GitHub();
      github.unavailableJob = name;
      await github.settle(github.execute("issue", github.addRun(), results));
      expect(github.open()).toHaveLength(1);
      expect(github.summaries).toEqual([]);
    },
  );
});

describe("the tested branch", () => {
  const move = async (github: GitHub, run: Run) => {
    github.outputs.clear();
    await github.settle(github.execute("tested", run));
    return github.outputs.get("tested");
  };

  test("follows the runs that passed, and only forward", async () => {
    const github = new GitHub();
    const [first, second, third] = [
      github.addRun(),
      github.addRun(),
      github.addRun(),
    ];
    second.verdict = "failure";
    expect(await move(github, first)).toBe("true");
    expect(github.tested).toBe(1);
    expect(await move(github, second)).toBe("false");
    expect(github.tested).toBe(1);
    expect(await move(github, third)).toBe("true");
    expect(github.tested).toBe(3);
    // A late rerun of an older commit must not deploy it.
    expect(await move(github, first)).toBe("false");
    expect(github.tested).toBe(3);
  });

  test("stays when a job was skipped or the caller passed none", async () => {
    const github = new GitHub();
    const run = github.addRun();
    await github.settle(
      github.execute("tested", run, {
        verify: { result: "success" },
        rust: { result: "skipped" },
      }),
    );
    expect(github.outputs.get("tested")).toBe("false");
    await github.settle(github.execute("tested", run, {}));
    expect(github.outputs.get("tested")).toBe("false");
    expect(github.tested).toBeUndefined();
  });

  test("a refused move passes only when a newer commit will move the branch", async () => {
    const github = new GitHub();
    const first = github.addRun();
    await move(github, first);
    const second = github.addRun();
    github.refuses = "refusing to allow a workflow change";
    expect(await failure(move(github, second))).toContain("refusing");
    github.addRun();
    expect(await move(github, second)).toBe("false");
    expect(github.tested).toBe(1);
  });

  test("a refused first creation goes the same way", async () => {
    const github = new GitHub();
    const first = github.addRun();
    github.refuses = "refusing to allow a workflow change";
    expect(await failure(move(github, first))).toContain("refusing");
    expect(github.outputs.get("tested")).toBe("false");
    github.addRun();
    expect(await move(github, first)).toBe("false");
    expect(github.tested).toBeUndefined();
  });

  test("a branch that went another way than main is an error, also with a newer commit", async () => {
    const github = new GitHub();
    const [first, second] = [github.addRun(), github.addRun()];
    await move(github, first);
    github.addRun();
    github.refuses = "Update is not a fast forward";
    github.diverged = true;
    expect(await failure(move(github, second))).toContain("not a fast forward");
  });

  test("moves forward after GitHub was busy, also when a newer commit exists", async () => {
    const github = new GitHub();
    const [first, second] = [github.addRun(), github.addRun()];
    await move(github, first);
    github.addRun();
    github.refuses = "Bad gateway";
    const work = move(github, second);
    // The first refusal has been answered by the time of the first pause.
    while (!github.log.some((line) => line.startsWith("Try 1"))) {
      await nextTurn();
    }
    github.refuses = undefined;
    expect(await work).toBe("true");
    expect(github.tested).toBe(2);
  });

  test("ends right when GitHub loses answers", async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const github = new GitHub(seeded(seed), true);
      const runs = [github.addRun(), github.addRun()];
      for (const run of runs) await move(github, run);
      expect(github.tested).toBe(2);
    }
  });
});

describe("the exact branch of a manual run", () => {
  test.each(["refs/heads/Main", "refs/heads/MAIN", ""])(
    "%s cannot report a failure or close a real one",
    async (ref) => {
      const github = new GitHub();
      github.ref = ref;
      const run = github.addRun("workflow_dispatch");
      run.verdict = "failure";
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(0);
      github.ref = "refs/heads/main";
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(1);
      github.ref = ref;
      run.verdict = "success";
      await github.settle(github.execute("issue", run));
      expect(github.open()).toHaveLength(1);
    },
  );

  test.each(["refs/heads/Master", "refs/heads/main", ""])(
    "%s cannot advance tested for master",
    async (ref) => {
      const github = new GitHub();
      github.branch = "master";
      github.ref = ref;
      const run = github.addRun("workflow_dispatch");
      await github.settle(github.execute("tested", run));
      expect(github.tested).toBeUndefined();
      expect(github.outputs.get("tested")).toBe("false");
      github.ref = "refs/heads/master";
      await github.settle(github.execute("tested", run));
      expect(github.tested).toBe(1);
      expect(github.outputs.get("tested")).toBe("true");
      run.verdict = "failure";
      await github.settle(github.execute("issue", run));
      expect(github.open()[0]?.title).toBe("CI fails on master");
    },
  );
});

describe("the permissions of main-status.yml", () => {
  const { jobs, on, permissions } = readWorkflow("main-status.yml");
  const outputs = Object.fromEntries(
    Object.entries(on.workflow_call?.outputs ?? {}).map(([name, output]) => [
      name,
      output.value,
    ]),
  );

  test("each job may write one thing", () => {
    expect(permissions).toEqual({});
    expect(jobs["issue"]?.permissions).toEqual({
      actions: "read",
      issues: "write",
    });
    expect(jobs["tested"]?.permissions).toEqual({ contents: "write" });
  });

  test("a caller learns what the move decided", () => {
    expect(jobs["tested"]?.outputs).toEqual({
      tested: "${{ steps.move.outputs.tested }}",
    });
    expect(outputs).toEqual({ tested: "${{ jobs.tested.outputs.tested }}" });
  });

  test.each([
    ["diagnostic-title", "DIAGNOSTIC_TITLE"],
    ["unavailable-job", "UNAVAILABLE_JOB"],
    ["failure-note", "FAILURE_NOTE"],
    ["issue-labels", "ISSUE_LABELS"],
    ["chosen-at", "CHOSEN_AT"],
  ])("only the issue job receives the optional %s", (input, variable) => {
    const passed = `\${{ inputs.${input} }}`;
    expect(on.workflow_call?.inputs?.[input]?.default).toBe("");
    expect(incident.with?.[input]).toBe(passed);
    expect(ACTIONS.issue.step.env?.[variable]).toBe(passed);
    expect(ACTIONS.tested.inputs).not.toContain(input);
  });

  test("both jobs pass their action all that it takes", () => {
    for (const [step, action] of [
      [incident, ACTIONS.issue],
      [move, ACTIONS.tested],
    ] as const) {
      expect(Object.keys(step.with ?? {}).sort()).toEqual(
        [...action.inputs].sort(),
      );
      for (const input of ["results", "branch"]) {
        expect(step.with?.[input]).toBe(`\${{ inputs.${input} }}`);
        expect(action.step.env?.[input.toUpperCase()]).toBe(
          `\${{ inputs.${input} }}`,
        );
      }
    }
  });

  test("the reports of one workflow wait for each other", () => {
    expect(jobs["issue"]?.concurrency).toEqual({
      group: "main-status-${{ github.workflow }}",
      queue: "max",
    });
  });

  test("the coverage step receives the same job results as the issue step", () => {
    expect(on.workflow_call?.inputs?.["runner-available"]?.default).toBe(false);
    for (const [name, input] of Object.entries({
      RESULTS: "results",
      BRANCH: "branch",
      UNAVAILABLE_JOB: "unavailable-job",
    })) {
      expect(coverage.env?.[name]).toBe(`\${{ inputs.${input} }}`);
      expect(incident.with?.[input]).toBe(coverage.env?.[name]);
    }
  });

  test("no job runs code from the repository, and none runs for a pull request", () => {
    for (const job of Object.values(jobs)) {
      // Without it, a failed job would skip the report about itself.
      expect(job.if?.startsWith("always() && ")).toBe(true);
      expect(job.steps?.length).toBeGreaterThan(0);
      for (const { run, uses = "", with: options } of job.steps ?? []) {
        expect(run).toBeUndefined();
        if (uses.startsWith("actions/github-script@")) continue;
        if (uses.startsWith("./.effect-config/.github/actions/")) continue;
        expect(uses).toMatch(/^actions\/checkout@/u);
        // The commit of this workflow, beside the clone that a self-hosted runner keeps.
        expect(options).toEqual({
          repository: "${{ job.workflow_repository }}",
          ref: "${{ job.workflow_sha }}",
          path: ".effect-config",
          "sparse-checkout": ".github/actions",
          "persist-credentials": false,
        });
      }
      const runs = (event_name: string, ref: string) =>
        evaluate(job.if ?? "", {
          inputs: { branch: "main" },
          github: { event_name, ref },
        });
      for (const event of ["push", "workflow_dispatch", "schedule"]) {
        expect(runs(event, "refs/heads/main")).toBe("true");
        expect(runs(event, "refs/heads/other")).toBe("false");
        expect(runs(event, "refs/tags/main")).toBe("false");
      }
      expect(runs("pull_request", "refs/pull/1/merge")).toBe("false");
      // A merged pull request's `closed` event has the branch as its ref.
      expect(runs("pull_request", "refs/heads/main")).toBe("false");
      expect(runs("pull_request_target", "refs/heads/main")).toBe("false");
    }
  });
});
