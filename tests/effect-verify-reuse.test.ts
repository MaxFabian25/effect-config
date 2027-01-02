import { describe, expect, test, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { Predicate } from "effect";
import { Sandbox } from "./sandbox.ts";
import { repository, Runs } from "./test-runs.ts";
import { evaluate, readAction, readStep, readWorkflow } from "./workflow.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const WORKFLOW = "effect-verify.yml";
const { jobs, permissions } = readWorkflow(WORKFLOW);
const pullRequest = jobs["effect-verify"];
const main = jobs["main"];
const step = (name: string) => readStep(WORKFLOW, "effect-verify", name);

describe("the two jobs of effect-verify.yml", () => {
  const runs = (
    job: typeof main,
    event_name: string,
    ref: string,
    found = "",
    cancelled = false,
  ) =>
    evaluate(
      job?.if ?? "",
      {
        github: { event_name, ref },
        inputs: { branch: "main" },
        needs: { today: { outputs: { found } } },
      },
      cancelled,
    );

  test("take turns, so that exactly one runs", () => {
    for (const [event, ref, onMain] of [
      ["push", "refs/heads/main", true],
      ["workflow_dispatch", "refs/heads/main", true],
      ["schedule", "refs/heads/main", true],
      ["workflow_dispatch", "refs/heads/topic", false],
      ["push", "refs/tags/main", false],
      ["pull_request", "refs/pull/7/merge", false],
      // The ref that a merged pull request's `closed` event has.
      ["pull_request", "refs/heads/main", false],
      // This event always has the branch that the pull request goes into.
      ["pull_request_target", "refs/heads/main", false],
    ] as const) {
      expect(runs(main, event, ref), `${event} ${ref}`).toBe(String(onMain));
      expect(runs(pullRequest, event, ref)).toBe(String(!onMain));
    }
  });

  test("leave a scheduled run without a test only when it found a full run by hand", () => {
    const { today } = jobs;
    const ref = "refs/heads/main";
    for (const event of ["push", "workflow_dispatch", "pull_request"]) {
      expect(runs(today, event, ref), event).toBe("false");
    }
    expect(runs(today, "schedule", ref)).toBe("true");
    expect(runs(today, "schedule", "refs/heads/topic")).toBe("false");

    expect(main?.needs).toBe("today");
    expect(runs(main, "schedule", ref, "true")).toBe("false");
    expect(runs(main, "schedule", ref, "false")).toBe("true");
    expect(runs(main, "schedule", ref, "", true)).toBe("false");
    // Without a status function, GitHub skips `main` whenever `today` is skipped or fails.
    expect(main?.if).toMatch(/^\$\{\{ !cancelled\(\) && /u);
    expect(pullRequest?.needs).toBeUndefined();

    expect(today?.["continue-on-error"]).toBe(true);
    expect(today?.permissions).toEqual({ actions: "read" });
    expect(today?.["runs-on"]).toBe(main?.["runs-on"]);
    const [checkout, look, ...others] = today?.steps ?? [];
    expect(others).toEqual([]);
    expect(checkout).toEqual({ ...main?.steps?.at(-3), if: undefined });
    expect(look?.uses).toBe("./.effect-config/.github/actions/find-full-run");
    expect(today?.outputs).toEqual({
      found: `\${{ steps.${look?.id}.outputs.found }}`,
    });
    expect(
      readWorkflow(WORKFLOW).on.workflow_call?.outputs?.["already-tested"]
        ?.value,
    ).toBe("${{ jobs.today.outputs.found }}");
  });

  test("run the same steps, and only the one for main can write or report", () => {
    expect(main?.steps).toEqual(pullRequest?.steps ?? []);
    expect(permissions).toEqual({});
    expect(new Set(Object.values(pullRequest?.permissions ?? {}))).toEqual(
      new Set(["read"]),
    );
    expect(main?.permissions).toEqual({
      actions: "read",
      contents: "write",
      issues: "write",
      "pull-requests": "read",
    });
    expect(main?.env).toEqual({
      MAIN_AFFECTED_ONLY: "${{ inputs.main-affected-only }}",
      REPORTS: "${{ inputs.report }}",
    });
    const inputs = readWorkflow(WORKFLOW).on.workflow_call?.inputs;
    expect(inputs?.["report"]?.default).toBe(true);
    expect(inputs?.["main-affected-only"]?.default).toBe(false);
    expect(pullRequest?.env).toBeUndefined();
  });

  test("move `tested` only after a pass, and report every end", () => {
    const names = [
      "Check out the actions of this workflow",
      "Move `tested` to the commit that passed",
      "Open, update or close the issue",
    ];
    const last = main?.steps?.slice(-3) ?? [];
    expect(last.map(({ name }) => name)).toEqual(names);
    const [checkout, move, report] = last;
    for (const { if: condition = "" } of last) {
      const on = (REPORTS?: string) =>
        evaluate(condition, { env: { REPORTS } });
      expect(on("true")).toBe("true");
      expect(on("false")).toBe("false");
      expect(on()).toBe("false");
    }
    // Without a status function, GitHub skips a step after a failure.
    expect(move?.if).not.toMatch(/always|failure|cancelled|success/u);
    for (const always of [checkout, report]) {
      expect(always?.if).toMatch(/^\$\{\{ always\(\) && /u);
    }
    expect(main?.outputs).toEqual({
      tested: `\${{ steps.${move?.id}.outputs.tested }}`,
      "chosen-at": report?.with?.["chosen-at"],
      reported: `\${{ steps.${report?.id}.outcome == 'success' }}`,
    });
    for (const [use, action] of [
      [move, "move-tested"],
      [report, "report-main"],
    ] as const) {
      expect(use?.uses).toBe(`./.effect-config/.github/actions/${action}`);
      expect(readAction(action).inputs).toEqual(
        expect.arrayContaining(Object.keys(use?.with ?? {})),
      );
    }
    // main-status.test.ts reads those of the report.
    expect(move?.with?.["results"]).toBe(
      '{"verify":{"result":"${{ job.status }}"}}',
    );
  });

  test("report from a job of its own when the run on main never got to its end", () => {
    const issue = jobs["issue"];
    const runs = (
      result: string,
      { reported = "", report = true, cancelled = false } = {},
    ) =>
      evaluate(
        issue?.if ?? "",
        {
          inputs: { report },
          needs: { main: { result, outputs: { reported } } },
        },
        cancelled,
      );
    expect(issue?.needs).toBe("main");
    // Without `cancelled()` or a function like it, a failed job would skip it.
    expect(issue?.if).toMatch(/^\$\{\{ !cancelled\(\) && /u);
    for (const result of ["failure", "cancelled", "success"]) {
      expect(runs(result), result).toBe("true");
      expect(runs(result, { reported: "true" }), result).toBe("false");
      expect(runs(result, { report: false }), result).toBe("false");
    }
    // Somebody cancelled the run.
    expect(runs("cancelled", { cancelled: true })).toBe("false");
    // On a pull request.
    expect(runs("skipped")).toBe("false");
    expect(issue?.permissions).toEqual({ actions: "read", issues: "write" });
    expect(issue?.["runs-on"]).toBe(main?.["runs-on"]);
    const [checkout, report, ...others] = issue?.steps ?? [];
    expect(others).toEqual([]);
    const own = main?.steps?.slice(-3) ?? [];
    expect(checkout).toEqual({ ...own[0], if: undefined });
    expect(report?.uses).toBe(own[2]?.uses);
    // This job chose no tests.
    expect(report?.with).toEqual({
      ...own[2]?.with,
      "chosen-at": undefined,
      results: "${{ toJSON(needs) }}",
    });
  });

  test("run where the caller says, and main on a runner of its own when it has one", () => {
    const takes = (inputs: Readonly<Record<string, string>>) =>
      [pullRequest, main].map((job) =>
        evaluate(job?.["runs-on"] ?? "", {
          inputs,
          vars: { CI_RUNNER: "own" },
          github: { event: {} },
        }),
      );
    expect(takes({})).toEqual(["own", "own"]);
    expect(takes({ "runs-on": "fast" })).toEqual(["fast", "fast"]);
    expect(takes({ "runs-on": "fast", "main-runs-on": "first" })).toEqual([
      "fast",
      "first",
    ]);
  });

  test.each([
    ["Run the first command of a pull request", "pull-request-first-command"],
    ["Run the last command of a pull request", "pull-request-command"],
  ])(
    "%s: only when it is given, and only for a pull request",
    (name, input) => {
      const starts = (event_name: string, command: string) =>
        evaluate(step(name).if ?? "", {
          inputs: { [input]: command },
          github: { event_name },
          cancelled: () => false,
        });
      expect(starts("pull_request", "true")).toBe("true");
      expect(starts("push", "true")).toBe("false");
      expect(starts("pull_request", "")).toBe("false");
    },
  );

  test("a first command that fails ends the run before anything is checked", () => {
    const first = step("Run the first command of a pull request");
    const ran = spawnSync("bash", ["-e", "-c", first.run ?? ""], {
      encoding: "utf8",
      env: { ...process.env, FIRST_CMD: "false | cat; echo went on" },
    });
    expect(ran.status).toBe(1);
    expect(ran.stdout).toBe("");
    const names = (pullRequest?.steps ?? []).map(({ name }) => name);
    const at = names.indexOf(first.name);
    const before = names.slice(0, at);
    expect(before.at(-1)).toBe("Install locked dependencies");
    // Only these start after a failure. The first one looks whether this command failed, the second one needs the first, and the others check nothing.
    const later = (pullRequest?.steps ?? []).slice(at + 1);
    expect(
      later
        .filter((one) =>
          /always\(\)|cancelled\(\)|failure\(\)/u.test(one.if ?? ""),
        )
        .map((one) => one.name),
    ).toEqual([
      'Set up "${{ inputs.after-tests-name }}"',
      "${{ inputs.after-tests-name }}",
      "Run the last command of a pull request",
      "Check out the actions of this workflow",
      "Open, update or close the issue",
    ]);
    expect(later.find(({ id }) => id === "after-tests-setup")?.if).toContain(
      "steps.first.outcome != 'failure'",
    );
  });

  test("nothing hides a failure", () => {
    for (const one of main?.steps ?? []) {
      expect(one["continue-on-error"], one.name).toBeUndefined();
    }
  });
});

describe("the merge into the newest main", () => {
  const merge = (
    box: Sandbox,
    base: string,
    head: string,
    start = "gone",
    workflow = "ci.yml",
  ) =>
    box.run(
      [
        "bash",
        "-e",
        "-o",
        "pipefail",
        "-c",
        step("Merge the pull request into the newest main").run ?? "",
      ],
      {
        BASE: `origin/${base}`,
        MAIN: "origin/main",
        HEAD_SHA: head,
        START_SHA: start,
        CALLER: `owner/repo/.github/workflows/${workflow}@refs/pull/7/merge`,
        GITHUB_SERVER_URL: "https://github.com",
        TOKEN: "made-up",
      },
    );
  /**
   * A pull request whose run started from the first main. After that, each entry of `later` is one commit on main.
   * `topic` is what the pull request itself changes.
   */
  const waited = (
    topic: Readonly<Record<string, string>>,
    later: ReadonlyArray<Readonly<Record<string, string>>>,
  ) => {
    const box = new Sandbox({
      ".github/workflows/ci.yml": "one\n",
      "script.ts": "one\n",
    });
    box.commit();
    box.git("switch", "-q", "-c", "topic");
    box.write(topic);
    const head = box.commit();
    // GitHub's own merge commit, with the main from the start as its first parent.
    box.git("switch", "-q", "--detach", "main");
    box.git("merge", "-q", "--no-ff", "-m", "Merge", head);
    const start = box.git("rev-parse", "HEAD");
    box.git("switch", "-q", "main");
    const commits = later.map((files) => {
      box.write(files);
      return box.commit();
    });
    box.git("update-ref", "refs/remotes/origin/main", "main");
    box.git("checkout", "-q", "--detach", head);
    return { box, head, start, commits };
  };
  /** A clone that has the branch checked out while main has moved on. */
  const clone = (mine: string, theirs: Readonly<Record<string, string>>) => {
    const box = new Sandbox({ a: "one\n" });
    box.commit();
    box.git("switch", "-q", "-c", "topic");
    box.write({ a: mine, b: "" });
    const head = box.commit();
    box.git("switch", "-q", "main");
    box.write(theirs);
    const newest = box.commit();
    box.git("update-ref", "refs/remotes/origin/main", newest);
    box.git("checkout", "-q", "--detach", head);
    return { box, head, newest };
  };

  test("tests both, with main as the first parent", () => {
    const { box, head, newest } = clone("two\n", { c: "new" });
    using _ = box;
    const ran = merge(box, "main", head);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1", "HEAD^2")).toBe(`${newest}\n${head}`);
    expect(box.read("a") + box.read("c")).toBe("two\nnew");
  });

  test("takes main when the pull request's own base is gone", () => {
    const { box, head, newest } = clone("two\n", { c: "new" });
    using _ = box;
    expect(merge(box, "parent", head).exitCode).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(newest);
  });

  test("fails on a conflict", () => {
    const { box, head } = clone("two\n", { a: "three\n" });
    using _ = box;
    const ran = merge(box, "main", head);
    expect(ran.exitCode).not.toBe(0);
    expect(ran.output).toContain("CONFLICT");
  });

  test("takes the main from before the first change of the caller's workflow since the run started", () => {
    const { box, head, start, commits } = waited({ mine: "new" }, [
      { other: "new" },
      { ".github/workflows/ci.yml": "two\n", "script.ts": "two\n" },
      { ".github/workflows/ci.yml": "three\n" },
    ]);
    using _ = box;
    const ran = merge(box, "main", head, start);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1", "HEAD^2")).toBe(
      `${commits[0]}\n${head}`,
    );
    expect(box.read("script.ts") + box.read("other")).toBe("one\nnew");
    expect(ran.output).toContain(`from before ${commits[1]}`);
  });

  test("takes the newest main when only other files have changed, another workflow included", () => {
    const { box, head, start, commits } = waited({ mine: "new" }, [
      { ".github/workflows/other.yml": "new\n" },
      { "script.ts": "two\n" },
    ]);
    using _ = box;
    const ran = merge(box, "main", head, start);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(commits[1]);
    expect(ran.output).not.toContain("from before");
  });

  test("takes a workflow's name literally, also when it has the signs of a pattern", () => {
    const { box, head, start, commits } = waited({ mine: "new" }, [
      { ".github/workflows/ci1.yml": "new\n" },
      { ".github/workflows/ci[1].yml": "new\n" },
    ]);
    using _ = box;
    const ran = merge(box, "main", head, start, "ci[1].yml");
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(commits[0]);
  });

  test("takes the newest main when only the pull request changes the workflow", () => {
    const { box, head, start, commits } = waited(
      { ".github/workflows/ci.yml": "mine\n" },
      [{ other: "new" }],
    );
    using _ = box;
    expect(merge(box, "main", head, start).exitCode).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(commits[0]);
  });

  test("takes the newest main when the workflow changed before the run started, on a branch older than that", () => {
    const { box, head } = waited({ mine: "new" }, []);
    using _ = box;
    box.git("switch", "-q", "main");
    box.write({ ".github/workflows/ci.yml": "two\n" });
    box.commit();
    box.git("switch", "-q", "--detach", "main");
    box.git("merge", "-q", "--no-ff", "-m", "Merge", head);
    const start = box.git("rev-parse", "HEAD");
    box.git("switch", "-q", "main");
    box.write({ other: "new" });
    const newest = box.commit();
    box.git("update-ref", "refs/remotes/origin/main", newest);
    expect(merge(box, "main", head, start).exitCode).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(newest);
  });

  test("takes the newest main when GitHub no longer has the commit of the start", () => {
    const { box, head, commits } = waited({ mine: "new" }, [
      { ".github/workflows/ci.yml": "two\n" },
    ]);
    using _ = box;
    const ran = merge(box, "main", head);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1")).toBe(commits[0]);
    expect(ran.output).toContain("can't tell");
  });
});

type Script = (...args: ReadonlyArray<unknown>) => Promise<void>;
const isScript = (value: unknown): value is { readonly default: Script } =>
  Predicate.hasProperty(value, "default") &&
  Predicate.isFunction(value.default);

/** One try of a job, as GitHub lists it. */
interface Job {
  readonly name?: string;
  readonly conclusion?: string | null;
  /** How the step with the tests ended. */
  readonly tests?: string | null;
  /** It never had a runner. */
  readonly waited?: boolean;
  /** What it asked of its runner. */
  readonly labels?: ReadonlyArray<string>;
  /** Nothing, when GitHub no longer has it or not yet. */
  readonly log?: string;
}

interface Run {
  readonly id: number;
  readonly branch?: string;
  readonly event?: string;
  /** The commit that it tested, if not one of its own. */
  readonly sha?: string;
  readonly conclusion?: string | null;
  readonly run_attempt?: number;
  /** The repository that it came from. */
  readonly from?: number;
  /** The workflow that it is a run of, if not the one that asks. */
  readonly workflow?: number;
  readonly jobs: ReadonlyArray<Job>;
}

describe("the search for what has passed before", () => {
  const TREE = "a".repeat(40);
  const system = `${process.platform}-${process.arch}`;
  const hash = (settings: string) =>
    createHash("sha256").update(settings).digest("hex").slice(0, 12);
  const record = (
    label: string,
    {
      on = system,
      settings = "docs off",
      tree = "b".repeat(40),
      ...commits
    }: {
      readonly on?: string;
      readonly settings?: string;
      readonly tree?: string;
      readonly base?: string;
      readonly head?: string;
      readonly pair?: ReadonlyArray<string>;
    } = {},
  ) =>
    JSON.stringify({
      label,
      ...commits,
      tree,
      system: on,
      inputs: `${hash(settings)}\n`,
    });
  const line = (text: string) => `2026-01-01T00:00:00.0000000Z ${text}\n`;
  /** The stand-in puts the number of the run in place of RUN. */
  const log = (text: string, folder = "-", run = "RUN") =>
    line("the tests") +
    line(
      `effect-tests-record ${folder}:${run} ${gzipSync(text).toString("base64")}`,
    ) +
    line("the end");

  const pageOf = (page = 1): [number, number] => [(page - 1) * 100, page * 100];

  const search = async (
    event: string,
    runs: ReadonlyArray<Run>,
    {
      affected = "",
      broken = "",
      checkout,
      commits = [],
      folder = ".",
      pairs = "",
      server = "https://github.com",
      statuses = {},
    }: {
      readonly affected?: string;
      /** "true" in effect-verify-pairs.yml. */
      readonly pairs?: string;
      /** What stands on the last commit of a pull request, by the name of its branch. */
      readonly statuses?: Readonly<Record<string, ReadonlyArray<object>>>;
      /** Where the script looks for the commits of the records and fetches them, with the real Git. */
      readonly checkout?: Sandbox;
      readonly server?: string;
      /** The commits of main before commit9, the newest first. The pull request of commit8 has the branch topic8. */
      readonly commits?: ReadonlyArray<string>;
      /** The call that GitHub gives no answer to. */
      readonly broken?: string;
      readonly folder?: string;
    } = {},
  ) => {
    using box = new Sandbox({});
    const outputs: Record<string, string> = {};
    const env: Record<string, string> = {};
    const said: Array<string> = [];
    const asked: Array<string> = [];
    const secrets: Array<string> = [];
    const fetches: Array<{
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>> | undefined;
    }> = [];
    const answer = <A>(name: string, value: A): Promise<A> => {
      asked.push(name);
      return name === broken
        ? Promise.reject(new Error("Bad gateway"))
        : Promise.resolve(value);
    };
    // A job's number tells its place: the third job of run 7 is 7002.
    const logOf = (id: number) => {
      const run = Math.floor(id / 1000);
      const { jobs = [] } = runs.find((one) => one.id === run) ?? {};
      return jobs[id % 1000]?.log?.replaceAll(":RUN ", `:${run} `);
    };
    const github = {
      paginate: async (
        list: (wanted: object) => Promise<{
          data: { jobs: ReadonlyArray<object> };
        }>,
        wanted: object,
      ) => {
        const all: Array<object> = [];
        for (let page = 1; ; page += 1) {
          const { jobs } = (await list({ ...wanted, page })).data;
          all.push(...jobs);
          if (jobs.length < 100) return all;
        }
      },
      rest: {
        actions: {
          getWorkflowRun: ({ run_id }: { run_id: number }) => {
            const run = runs.find(({ id }) => id === run_id);
            return answer(run_id === context.runId ? "run" : `run ${run_id}`, {
              data: {
                id: run_id,
                workflow_id: run?.workflow ?? 7,
                head_sha: `commit${run_id}`,
                head_repository: { id: run?.from ?? 1 },
              },
            });
          },
          listWorkflowRuns: (wanted: {
            branch: string;
            event?: string;
            page?: number;
          }) =>
            answer(`runs of ${wanted.branch}`, {
              data: {
                workflow_runs: runs
                  .map(
                    ({
                      branch = "main",
                      conclusion = "success",
                      event = "push",
                      from = 1,
                      id,
                      run_attempt = 1,
                      sha = `commit${id}`,
                    }) => ({
                      id,
                      branch,
                      conclusion,
                      event,
                      run_attempt,
                      head_sha: sha,
                      head_repository: { id: from },
                    }),
                  )
                  .filter(
                    (run) =>
                      run.branch === wanted.branch &&
                      (wanted.event ?? run.event) === run.event,
                  )
                  .slice(...pageOf(wanted.page)),
              },
            }),
          listJobsForWorkflowRun: (wanted: {
            run_id: number;
            filter: string;
            page: number;
          }) =>
            answer(`jobs of ${wanted.run_id}`, {
              data: {
                jobs: (runs.find(({ id }) => id === wanted.run_id)?.jobs ?? [])
                  // Without this filter, GitHub names only the newest try.
                  .slice(wanted.filter === "all" ? 0 : -1)
                  .map(
                    (
                      {
                        conclusion = "success",
                        labels = ["own"],
                        name = "verify / Effect verify on main",
                        tests = "success",
                        waited = false,
                      },
                      index,
                    ) => ({
                      id: wanted.run_id * 1000 + index,
                      name,
                      labels,
                      conclusion,
                      completed_at: new Date(
                        Date.UTC(2026, 0, 1, wanted.run_id, index),
                      ).toISOString(),
                      steps: waited
                        ? []
                        : [
                            { name: "Set up", conclusion: "success" },
                            {
                              name: "Run the tests that have to run",
                              conclusion: tests,
                            },
                          ],
                    }),
                  )
                  .slice(...pageOf(wanted.page)),
              },
            }),
          downloadJobLogsForWorkflowRun: ({
            headers,
            job_id,
          }: {
            headers: { range: string };
            job_id: number;
          }) => {
            expect(headers.range).toBe("bytes=0-0");
            const size = logOf(job_id)?.length;
            return size === undefined
              ? Promise.reject(new Error("Not found"))
              : answer(`log ${job_id}`, {
                  headers: { "content-range": `bytes 0-0/${size}` },
                  url: `https://logs/${job_id}`,
                });
          },
        },
        repos: {
          listPullRequestsAssociatedWithCommit: ({
            commit_sha,
          }: {
            commit_sha: string;
          }) => {
            const ref = commits.includes(commit_sha)
              ? commit_sha.replace("commit", "topic")
              : "topic";
            return answer(`pulls of ${commit_sha}`, {
              data: [{ head: { ref, sha: `head of ${ref}` } }],
            });
          },
          listCommitStatusesForRef: ({ ref }: { ref: string }) =>
            answer(`statuses of ${ref}`, {
              data: statuses[ref.replace("head of ", "")] ?? [],
            }),
        },
      },
    };
    const get = (url: string, { headers }: { headers: { range: string } }) => {
      const from = Number(/^bytes=(\d+)-$/u.exec(headers.range)?.[1]);
      asked.push(`from ${from}`);
      const text = logOf(Number(url.split("/").at(-1))) ?? "";
      return Promise.resolve(new Response(text.slice(from)));
    };
    const context = {
      repo: { owner: "owner", repo: "app" },
      serverUrl: server,
      runId: 9,
      sha: "commit9",
      eventName: event,
      payload: {
        repository: { id: 1 },
        ...(event === "pull_request" && {
          pull_request: { head: { ref: "topic" } },
        }),
      },
    };
    const core = {
      setOutput: (name: string, value: string) => (outputs[name] = value),
      exportVariable: (name: string, value: string) => (env[name] = value),
      info: (text: string) => said.push(text),
      getInput: (name: string) => (name === "github-token" ? "token" : ""),
      setSecret: (text: string) => secrets.push(text),
    };
    const exec = {
      getExecOutput: (
        program: string,
        args: ReadonlyArray<string>,
        options: { readonly env?: Readonly<Record<string, string>> },
      ) => {
        if (args[0] === "fetch" || args.includes("--ignore-missing")) {
          if (args[0] === "fetch") fetches.push({ args, env: options.env });
          const ran = checkout?.run([program, ...args], options.env);
          return Promise.resolve({
            stdout: ran?.output ?? "",
            stderr: ran?.output ?? "",
            exitCode: ran?.exitCode ?? 0,
          });
        }
        if (args[0] !== "rev-list")
          return Promise.resolve({ stdout: `${TREE}\n`, exitCode: 0 });
        const all = ["commit9", ...commits];
        const old = args.flatMap((arg) =>
          arg.startsWith("^") ? [all.indexOf(arg.slice(1))] : [],
        );
        // Git ends with an error for a commit that the checkout lacks.
        if (old.includes(-1))
          return Promise.resolve({ stdout: "", exitCode: 128 });
        const end = Math.min(all.length, ...old);
        return Promise.resolve({
          stdout: `${all.slice(0, end).join("\n")}\n`,
          exitCode: 0,
        });
      },
    };
    const code = String(step("Find what has passed before").with?.["script"]);
    const loaded: unknown = await import(
      `data:text/javascript;base64,${Buffer.from(
        `export default async (github, context, core, exec, require, process, fetch) => {${code}\n}`,
      ).toString("base64")}`
    );
    if (!isScript(loaded)) throw new Error("the script did not load");
    await loaded.default(
      github,
      context,
      core,
      exec,
      createRequire(import.meta.url),
      {
        platform: process.platform,
        arch: process.arch,
        env: {
          BRANCH: "main",
          FOLDER: folder,
          MAIN_AFFECTED_ONLY: affected,
          PAIRS: pairs,
          RUNNER_TEMP: box.root,
          SETTINGS: "docs off",
        },
      },
      get,
    );
    const earlier = env["EFFECT_TESTS_EARLIER"] ?? "";
    /** The records in a folder by their labels, and the text of another file. */
    const read = (inside: string) =>
      fs
        .readdirSync(path.join(earlier, inside), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name }) => name)
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
        .map((name) => {
          const text = fs.readFileSync(
            path.join(earlier, inside, name),
            "utf8",
          );
          return /"label":"([^"]*)"/u.exec(text)?.[1] ?? text;
        });
    return {
      outputs,
      env,
      files: read(""),
      onMain: fs.existsSync(path.join(earlier, "main"))
        ? read("main")
        : undefined,
      said: said.join("\n"),
      asked,
      fetches,
      secrets,
    };
  };
  const ofPull = (id: number, jobs: ReadonlyArray<Job>, more = {}): Run => ({
    id,
    branch: "topic",
    event: "pull_request",
    jobs: jobs.map((job) => ({ name: "verify / Effect verify", ...job })),
    ...more,
  });

  test("finds for main what the pull request of its commit passed on this content", async () => {
    const { asked, env, files, outputs } = await search("push", [
      ofPull(3, [{ log: log(record("pull", { tree: TREE })) }]),
      { id: 2, jobs: [{ log: log(record("main")) }] },
    ]);
    expect(asked).toContain("pulls of commit9");
    expect(files).toEqual(["pull"]);
    expect(outputs).toEqual({ same: "true" });
    // The names that `effect-config tests` reads.
    expect(Object.keys(env)).toHaveLength(3);
    expect(env["EFFECT_TESTS_EARLIER"]).toMatch(/\/effect-tests$/u);
    expect(env["EFFECT_TESTS_RECORD"]).toBe("-:9");
    expect(env["EFFECT_TESTS_SETTINGS"]).toBe(hash("docs off"));
  });

  test("reads no log of GitHub's machines with another system, where a failure says nothing about this one", async () => {
    const [own, other] =
      process.platform === "darwin"
        ? ["macos-latest", "ubuntu-latest"]
        : ["ubuntu-latest", "macos-latest"];
    const { asked, onMain } = await search(
      "push",
      [
        {
          id: 2,
          conclusion: "failure",
          jobs: [
            { labels: [own], log: log(record("own")) },
            { labels: [other], log: log(record("other", { on: "other" })) },
            { labels: ["windows-latest"], conclusion: "failure", log: "" },
          ],
        },
      ],
      { affected: "true" },
    );
    expect(onMain).toEqual(["own", ""]);
    expect(asked.filter((one) => one.startsWith("log "))).toEqual(["log 2000"]);
  });

  test("finds what each job of effect-verify-pairs.yml that runs the tests passed", async () => {
    const names = Object.values(
      readWorkflow("effect-verify-pairs.yml").jobs,
    ).flatMap(({ name, steps }) =>
      steps?.some((one) => one.name === "Run the tests that have to run")
        ? [`verify / ${name ?? ""}`]
        : [],
    );
    expect(new Set(names).size).toBe(3);
    const { files } = await search("push", [
      ofPull(
        3,
        names.map((name) => ({ name, log: log(record(name)) })),
      ),
    ]);
    expect(files.toSorted()).toEqual(names.toSorted());
  });

  describe("after pushes that gave way to this one", () => {
    const pull = (id: number, branch: string) =>
      ofPull(id, [{ log: log(record(branch)) }], { branch });
    const onMain = (id: number, sha: string): Run => ({
      id,
      sha,
      jobs: [{ log: log(record("main")) }],
    });
    const runs = [
      pull(6, "topic"),
      pull(5, "topic8"),
      pull(4, "topic7"),
      pull(3, "topic6"),
    ];
    const commits = ["commit8", "commit7", "commit6"];

    test("finds what each pull request since the last record of main passed", async () => {
      const { files } = await search("push", [...runs, onMain(2, "commit7")], {
        affected: "true",
        commits,
      });
      expect(files).toEqual(["topic", "topic8"]);
    });

    test.each<[string, ReadonlyArray<Run>, object]>([
      ["main has no record", runs, { affected: "true" }],
      [
        "Git doesn't know the commit of a record",
        [...runs, onMain(2, "gone")],
        { affected: "true" },
      ],
      [
        "main always runs everything",
        [...runs, onMain(2, "commit7")],
        { affected: "" },
      ],
    ])("asks only about its own commit when %s", async (_, all, more) => {
      const { asked, files } = await search("push", all, { commits, ...more });
      expect(files).toEqual(["topic"]);
      expect(asked.filter((one) => one.startsWith("pulls"))).toEqual([
        "pulls of commit9",
      ]);
    });
  });

  describe("for a pull request that passed in the run of another one", () => {
    const NAME = "tested together";
    const passed = (run: number, more = {}) => ({
      context: NAME,
      state: "success",
      description: "Passed with #12",
      target_url: `https://github.com/owner/app/actions/runs/${run}`,
      ...more,
    });
    // GitHub lists a run by the branch that it belongs to, so it is no run of "topic".
    const pairRun = (id: number, more = {}) =>
      ofPull(id, [{ log: log(record(`pair ${id}`)) }], {
        branch: "other",
        ...more,
      });
    const own = ofPull(3, [{ log: log(record("own")) }]);

    test("finds the results in that run", async () => {
      const { files } = await search("push", [own, pairRun(5)], {
        pairs: "true",
        statuses: { topic: [passed(5)] },
      });
      expect(files).toEqual(["pair 5", "own"]);
    });

    test("reads the run once when main has got both pull requests", async () => {
      const { files } = await search(
        "push",
        [
          pairRun(5, { branch: "topic8" }),
          { id: 2, sha: "commit7", jobs: [{ log: log(record("main")) }] },
        ],
        {
          affected: "true",
          commits: ["commit8", "commit7"],
          pairs: "true",
          statuses: { topic: [passed(5)] },
        },
      );
      expect(files).toEqual(["pair 5"]);
    });

    test.each<[string, object, object]>([
      ["still tests it", { state: "pending" }, {}],
      [
        "failed with it",
        { description: "Alone from now on, because it failed with #12" },
        {},
      ],
      ["wrote another check", { context: "test" }, {}],
      [
        "is in another repository",
        // As long as the right address, so that cutting it off leaves the same number.
        { target_url: "https://github.com/owner/abc/actions/runs/5" },
        {},
      ],
      ["is of another workflow", {}, { workflow: 8 }],
      ["comes from a fork", {}, { from: 2 }],
    ])("takes nothing from a run that %s", async (_, status, run) => {
      const { files } = await search("push", [own, pairRun(5, run)], {
        pairs: "true",
        statuses: { topic: [passed(5, status)] },
      });
      expect(files).toEqual(["own"]);
    });

    test("asks for no statuses in a workflow without pairs, which has no right to", async () => {
      const { asked, files } = await search("push", [own, pairRun(5)], {
        statuses: { topic: [passed(5)] },
      });
      expect(asked.join()).not.toContain("statuses");
      expect(files).toEqual(["own"]);
    });

    test.each(["statuses of head of topic", "run 5"])(
      "keeps its own results when GitHub gives no answer for: %s",
      async (broken) => {
        const { files, outputs, said } = await search(
          "push",
          [own, pairRun(5)],
          {
            broken,
            pairs: "true",
            statuses: { topic: [passed(5)] },
          },
        );
        expect(files).toEqual(["own"]);
        expect(outputs).toEqual({ same: "false" });
        expect(said).toContain("results of pairs can't be read");
      },
    );

    test("goes by the words that effect-verify-pairs.yml writes, and may read them there only", () => {
      const pairs = readWorkflow("effect-verify-pairs.yml").jobs;
      const script = String(
        pairs["pair"]?.steps?.find(({ name }) =>
          name?.startsWith("Choose a pull request"),
        )?.with?.["script"],
      );
      expect(script).toContain(`const NAME = "${NAME}"`);
      const last = String(
        pairs["pair"]?.steps?.find(({ name }) =>
          name?.startsWith("Merge the other pull request"),
        )?.with?.["script"],
      );
      expect(last).toContain(
        'await say(PARTNER, "success", `Passed with #${mine.number}`)',
      );
      expect(pairs["main"]?.env?.["PAIRS"]).toBe("true");
      expect(pairs["main"]?.permissions).toMatchObject({ statuses: "read" });
      // A caller that doesn't grant this right couldn't start the workflow.
      expect(main?.permissions).not.toHaveProperty("statuses");
      expect(main?.env).not.toHaveProperty("PAIRS");
    });
  });

  describe("for a squashed pull request whose branch is gone", () => {
    /** GitHub's side, and a fresh checkout of main without the pull request's own commit. */
    const merged = () => {
      const server = new Sandbox({});
      const github = path.join(server.root, "owner/app");
      fs.mkdirSync(github, { recursive: true });
      const git = (...args: ReadonlyArray<string>) =>
        server.git("-C", github, ...args);
      const commit = (file: string) => {
        server.write({ [`owner/app/${file}`]: file });
        git("add", "-A");
        git("commit", "-q", "-m", file);
        return git("rev-parse", "HEAD");
      };
      git("init", "-q", "-b", "main");
      // As on GitHub, which keeps the commits of a deleted branch.
      git("config", "uploadpack.allowAnySHA1InWant", "true");
      const base = commit("a");
      git("switch", "-q", "-c", "topic");
      const head = commit("b");
      const tree = git("rev-parse", "HEAD^{tree}");
      git("switch", "-q", "main");
      git("merge", "-q", "--squash", "topic");
      git("commit", "-q", "-m", "squashed");
      commit("c");
      git("branch", "-q", "-D", "topic");
      const checkout = new Sandbox({});
      checkout.git("clone", "-q", `file://${github}`, ".");
      return {
        base,
        checkout,
        head,
        tree,
        url: `file://${server.root}`,
        [Symbol.dispose]: () => {
          server[Symbol.dispose]();
          checkout[Symbol.dispose]();
        },
      };
    };
    const has = (box: Sandbox, commit: string) =>
      box.run(["git", "cat-file", "-e", commit]).exitCode === 0;

    test("fetches its commit, from which Git makes the tested content again", async () => {
      using at = merged();
      const { base, checkout, head, tree } = at;
      expect(has(checkout, head)).toBe(false);
      const runs = [ofPull(3, [{ log: log(record("pull", at)) }])];
      const more = { affected: "true", checkout, server: at.url };
      const first = await search("push", runs, more);
      expect(first.said).toContain("Fetched 1 commits");
      expect(checkout.git("merge-tree", "--write-tree", base, head)).toBe(tree);
      // The login stands in no argument, and GitHub hides it in the log.
      const [fetched] = first.fetches;
      const [login = ""] = first.secrets;
      expect(Buffer.from(login, "base64").toString()).toBe(
        "x-access-token:token",
      );
      expect(fetched?.args.join(" ")).not.toContain(login);
      expect(fetched?.env).toMatchObject({
        GIT_CONFIG_KEY_0: `http.${at.url}/.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${login}`,
      });
      // Nothing is missing now.
      expect((await search("push", runs, more)).fetches).toEqual([]);
    });

    test("fetches both commits of a pair, and not the one that joined them", async () => {
      using at = merged();
      const pair = { ...at, head: "c".repeat(40), pair: [at.head, at.base] };
      const ran = await search(
        "push",
        [ofPull(3, [{ log: log(record("pull", pair)) }])],
        {
          affected: "true",
          checkout: at.checkout,
          server: at.url,
        },
      );
      expect(ran.said).toContain("Fetched 1 commits");
      expect(has(at.checkout, at.head)).toBe(true);
    });

    test("goes on without a commit that GitHub no longer has", async () => {
      using at = merged();
      const gone = { ...at, head: "c".repeat(40) };
      const ran = await search(
        "push",
        [
          ofPull(3, [{ log: log(record("pull", gone)) }]),
          { id: 2, jobs: [{ log: log(record("main")) }] },
        ],
        { affected: "true", checkout: at.checkout, server: at.url },
      );
      expect(ran.said).toContain("can't be fetched, so more tests run");
      expect(ran.files).toEqual(["pull"]);
      expect(ran.onMain).toEqual(["main", ""]);
    });

    test("hands Git nothing from a record that isn't the name of a commit", async () => {
      using at = merged();
      const ran = await search(
        "push",
        [
          ofPull(3, [
            { log: log(record("pull", { ...at, head: "--upload-pack=x" })) },
          ]),
        ],
        { checkout: at.checkout, server: at.url },
      );
      expect(ran.files).toEqual(["pull"]);
      expect(ran.fetches).toEqual([]);
    });
  });

  test("finds the pushes and tries of a pull request, the newest first, each once", async () => {
    const { files, onMain, outputs } = await search("pull_request", [
      ofPull(9, [
        { log: log(record("first try")) },
        { log: log(record("second try")) },
        { conclusion: null, waited: true },
      ]),
      ofPull(8, [{ log: log(record("newer")) }]),
      ofPull(7, [
        { log: log(record("older")) },
        // Other jobs of the caller.
        { name: "deploy", log: log(record("no")) },
        { name: "verify / Report a run that didn't", log: log(record("no")) },
      ]),
      { id: 6, jobs: [{ log: log(record("main")) }] },
    ]);
    expect(files).toEqual(["second try", "first try", "newer", "older"]);
    expect(outputs).toEqual({ same: "false" });
    expect(onMain).toBeUndefined();
  });

  test("takes nothing from a fork, or from a call for another folder", async () => {
    const runs = [
      ofPull(3, [{ log: log(record("fork")) }], { from: 2 }),
      ofPull(4, [
        { log: log(record("root")) },
        { log: log(record("web"), "apps-web") },
      ]),
    ];
    const { env, files } = await search("push", runs, { folder: "apps/web" });
    expect(files).toEqual(["web"]);
    expect(env["EFFECT_TESTS_RECORD"]).toBe("apps-web:9");
    expect((await search("push", runs)).files).toEqual(["root"]);
  });

  test("takes the last record in a log, and never the text of a test", async () => {
    const text = line(
      `(fail) effect-tests-record -:RUN ${gzipSync(record("test")).toString("base64")}`,
    );
    const { files } = await search("push", [
      ofPull(3, [{ log: log(record("early")) + log(record("last")) + text }]),
    ]);
    expect(files).toEqual(["last"]);
    // A test of this package prints such a line for a folder of its own, and a copied log can hold one for this folder.
    for (const other of [
      log(record("copy"), "sandbox", "8"),
      log(record("copy"), "-", "8"),
    ]) {
      const ran = await search("push", [
        ofPull(3, [{ log: log(record("own")) + other }]),
      ]);
      expect(ran.files).toEqual(["own"]);
    }
  });

  test("reads only the end of a long log, unless the record stands before it", async () => {
    const long = line("x".repeat(99)).repeat(4_000);
    const near = await search("push", [
      ofPull(3, [{ log: long + log(record("near")) }]),
    ]);
    expect(near.files).toEqual(["near"]);
    const [from = "", ...others] = near.asked.filter((one) =>
      one.startsWith("from"),
    );
    expect(others).toEqual([]);
    expect(Number(from.slice(5))).toBeGreaterThan(200_000);
    const far = await search("push", [
      ofPull(3, [{ log: log(record("far")) + long }]),
    ]);
    expect(far.files).toEqual(["far"]);
  });

  test("reads what the command writes", async () => {
    using box = repository();
    const ran = new Runs(box).push();
    const written = ran.output
      .replaceAll("-record sandbox ", "-record sandbox:RUN ")
      .split("\n")
      .map(line)
      .join("");
    const { files } = await search("push", [ofPull(3, [{ log: written }])], {
      folder: "sandbox",
    });
    expect(ran.record).not.toBe("");
    expect(files).toEqual([ran.record]);
  });

  test("asks nothing for a run by hand, which still writes its own record", async () => {
    const { asked, env, outputs } = await search("workflow_dispatch", []);
    expect(asked).toEqual([]);
    expect(outputs).toEqual({});
    expect(env["EFFECT_TESTS_RECORD"]).toBe("-:9");
  });

  test.each(["run", "pulls of commit9", "runs of topic", "jobs of 3"])(
    "lets everything run when GitHub gives no answer for: %s",
    async (broken) => {
      const runs = [ofPull(3, [{ log: log(record("", { tree: TREE })) }])];
      const { files, outputs, said } = await search("push", runs, { broken });
      expect(files).toEqual([]);
      expect(outputs).toEqual({});
      expect(said).toContain("so more tests run");
    },
  );

  test("counts the content as passed only with the same system and checks", async () => {
    for (const other of [
      { on: "other-x64" },
      { settings: "docs on" },
      { tree: "c".repeat(40) },
    ]) {
      const { outputs } = await search("push", [
        ofPull(3, [{ log: log(record("", { tree: TREE, ...other })) }]),
      ]);
      expect(outputs).toEqual({ same: "false" });
    }
    // Each setting of a step that the same content leaves out, and what those steps need.
    const settings =
      step("Find what has passed before").env?.["SETTINGS"] ?? "";
    expect(settings).toContain("job.workflow_sha");
    const gates = (main?.steps ?? [])
      .filter((one) => one.if?.includes("steps.passed.outputs.same"))
      .flatMap((one) => [...(one.if ?? "").matchAll(/inputs\.[\w-]+/gu)])
      .map(([name]) => name);
    expect(new Set(gates).size).toBe(6);
    for (const name of [
      ...gates,
      "inputs.working-directory",
      "inputs.bun-version",
      "inputs.setup-command",
    ]) {
      expect(settings).toContain(name);
    }
  });

  test("goes by the name of the step that runs the tests", () => {
    const find = step("Find what has passed before");
    expect(find.if).toBe(step("Run the tests that have to run").if);
    const report = step("Open, update or close the issue");
    expect(report.with?.["chosen-at"]).toBe(
      `\${{ steps.${find.id}.outputs.chosen-at }}`,
    );
    const { outputs } = readWorkflow(WORKFLOW).on.workflow_call ?? {};
    expect(outputs?.["chosen-at"]?.value).toBe(
      "${{ jobs.main.outputs.chosen-at }}",
    );
  });

  describe("on main, when a push may leave out what no change reaches", () => {
    const passed = (id: number): Run => ({
      id,
      jobs: [{ log: log(record(String(id))) }],
    });

    test("hands over the records of main, the newest first", async () => {
      const { files, onMain, outputs } = await search(
        "push",
        [
          {
            id: 9,
            conclusion: null,
            jobs: [{ conclusion: null, waited: true }],
          },
          // GitHub gives no log for a moment after a job.
          { id: 8, jobs: [{}] },
          passed(7),
          { ...passed(6), event: "schedule" },
          { ...passed(5), event: "pull_request" },
          passed(4),
        ],
        { affected: "true" },
      );
      expect(files).toEqual([]);
      expect(onMain).toEqual(["7", "6", "4", ""]);
      expect(Date.parse(outputs["chosen-at"] ?? "")).toBeGreaterThan(
        Date.now() - 60_000,
      );
    });

    test.each<[string, boolean, Job]>([
      ["failed and left no log", true, { conclusion: "failure" }],
      [
        "failed and left no record",
        true,
        { conclusion: "failure", log: line("the end") },
      ],
      [
        "failed with a damaged record",
        true,
        {
          conclusion: "failure",
          log: line("effect-tests-record -:RUN H4sIAAAA"),
        },
      ],
      [
        "was stopped in its tests",
        true,
        { conclusion: "cancelled", tests: "cancelled", log: "" },
      ],
      [
        "lost its runner in its tests",
        true,
        { conclusion: "failure", tests: null, log: "" },
      ],
      [
        "failed before its tests",
        false,
        { conclusion: "failure", tests: "skipped", log: "" },
      ],
      [
        "was another job",
        false,
        { conclusion: "failure", name: "deploy", log: "" },
      ],
      [
        "tested another folder",
        false,
        { conclusion: "failure", log: log(record(""), "apps-web") },
      ],
      ["passed", false, {}],
    ])("names the commit of a job that %s: %s", async (_, expected, job) => {
      const { onMain } = await search(
        "push",
        // Its second try passed, which hides nothing.
        [{ id: 5, run_attempt: 2, jobs: [job, ...passed(5).jobs] }],
        { affected: "true" },
      );
      expect(onMain).toEqual(["5", expected ? "commit5\n" : ""]);
    });

    test("leaves out a run that a newer one replaced while it waited", async () => {
      const waited: Job = { conclusion: "cancelled", waited: true };
      const { onMain } = await search(
        "push",
        [{ id: 5, conclusion: "cancelled", jobs: [waited] }],
        { affected: "true" },
      );
      expect(onMain).toEqual([""]);
    });

    test("names the commit of a failed job after the first hundred of its run", async () => {
      const others = Array.from({ length: 100 }, () => ({ name: "other" }));
      const { onMain } = await search(
        "push",
        [{ id: 5, jobs: [...others, { conclusion: "failure" }] }],
        { affected: "true" },
      );
      expect(onMain).toEqual(["commit5\n"]);
    });

    test("reads the newest twenty runs, each other one of the newest hundred that didn't pass, and each rerun", async () => {
      const runs = Array.from({ length: 130 }, (_, index) => ({
        ...passed(140 - index),
        ...(index === 24 && { conclusion: "failure" }),
        ...(index === 25 && { conclusion: "timed_out" }),
        ...(index === 26 && { run_attempt: 2 }),
        ...(index === 27 && { conclusion: "cancelled" }),
        // One that still runs can hold a job that has failed.
        ...(index === 28 && { conclusion: null }),
        // The pushes since know what it failed.
        ...(index === 110 && { conclusion: "failure" }),
        ...(index === 120 && { run_attempt: 2 }),
      }));
      const { onMain } = await search("push", runs, { affected: "true" });
      expect(onMain).toEqual([
        ...Array.from({ length: 20 }, (_, index) => String(140 - index)),
        "116",
        "115",
        "114",
        "113",
        "112",
        "20",
        "",
      ]);
    });

    test("leaves its list of commits away when GitHub gives no whole answer", async () => {
      for (const broken of ["runs of main", "jobs of 2"]) {
        const { onMain, outputs, said } = await search(
          "push",
          [passed(3), passed(2)],
          {
            affected: "true",
            broken,
          },
        );
        expect(onMain ?? []).not.toContain("");
        expect(outputs).toMatchObject({ same: "false" });
        expect(said).toContain("so more tests run");
      }
    });

    test("asks nothing for a daily run, which still names the time", async () => {
      const options = { affected: "true" };
      const { asked, onMain, outputs } = await search(
        "schedule",
        [passed(3)],
        options,
      );
      expect(asked).toEqual([]);
      expect(onMain).toBeUndefined();
      expect(outputs["chosen-at"]).toBeDefined();
    });

    test("does none of this when it is off", async () => {
      const { asked, onMain, outputs } = await search("push", [passed(3)], {
        affected: "false",
      });
      expect(asked).not.toContain("runs of main");
      expect(onMain).toBeUndefined();
      expect(outputs["chosen-at"]).toBeUndefined();
    });
  });
});

describe("what a run on the same content leaves out", () => {
  const leavesOut = (one: ReturnType<typeof step>) =>
    one.if?.includes("steps.passed.outputs.same != 'true'") === true;

  test("is what the content alone decides", () => {
    const names = main?.steps?.filter(leavesOut).map(({ name }) => name);
    expect(names).toEqual([
      "Check Effect types and lint (single pass)",
      "Check Effect types",
      "Lint with Oxlint and @effect/tsgo",
      "Check formatting with bun fmt",
      "Audit repository contract with effect-doctor",
      "Audit Markdown docs contract with effect-doctor docs",
      "Validate GitHub Actions workflows with actionlint",
    ]);
  });

  test("ran before the step that writes the record, so a record proves it passed", () => {
    const all = main?.steps ?? [];
    const writes = all.findIndex(
      ({ name }) => name === "Run the tests that have to run",
    );
    expect(all.findLastIndex(leavesOut)).toBeLessThan(writes);
    expect(writes).toBeGreaterThan(0);
  });
});
