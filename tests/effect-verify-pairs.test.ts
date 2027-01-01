import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Predicate, Result } from "effect";
import { makePairs } from "../scripts/pairs.ts";
import { Sandbox } from "./sandbox.ts";
import { evaluate, readStep, readWorkflow, WORKFLOWS } from "./workflow.ts";

const WORKFLOW = "effect-verify-pairs.yml";
const { jobs } = readWorkflow(WORKFLOW);
const read = (file: string) => fs.readFileSync(file, "utf8");
const SOURCE = read(path.join(WORKFLOWS, "effect-verify.yml"));
const EXTRA = read(
  path.resolve(import.meta.dirname, "../scripts/effect-verify-pairs.yml"),
);

type Script = (...args: ReadonlyArray<unknown>) => Promise<void>;
const isScript = (value: unknown): value is { readonly default: Script } =>
  Predicate.hasProperty(value, "default") &&
  Predicate.isFunction(value.default);
const code = String(
  readStep(
    WORKFLOW,
    "pair",
    "Choose a pull request to test together with this one",
  ).with?.["script"],
);
const loaded: unknown = await import(
  `data:text/javascript;base64,${Buffer.from(
    `export default async (github, context, core, exec, process, setTimeout) => {${code}\n}`,
  ).toString("base64")}`
);
if (!isScript(loaded)) throw new Error("the script did not load");
const script = loaded.default;

const ADDRESS = "https://github.com/owner/app/actions/runs/";

interface Run {
  readonly id: number;
  readonly sha: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
}
interface Status {
  readonly id: number;
  readonly sha: string;
  readonly context: string;
  readonly state: string;
  readonly description: string;
  readonly target_url: string;
}

/** GitHub with one approved pull request for each number. Number 3 has the commit "c3", and its run is 30. */
class World {
  readonly pulls = new Map<
    number,
    { sha: string; approved: boolean; merged: boolean; fork: boolean }
  >();
  runs: Array<Run> = [];
  readonly statuses: Array<Status> = [];
  readonly restarted: Array<number> = [];
  readonly refs = new Set<string>();
  /** Pairs of commits that don't merge. */
  readonly conflicts = new Set<string>();
  /** What happens at each wait. */
  tick: () => void = () => {};
  /** Whether a run sees only the statuses that it wrote itself, because GitHub hasn't spread the others yet. */
  stale = false;
  /** What happens as soon as a run was started again. */
  startedAgain: () => Promise<unknown> = () => Promise.resolve();
  /** What happens right after a status is written. */
  written: (status: Status) => void = () => {};
  /** What happens when a run asks for the jobs of another one. */
  jobsRead: () => void = () => {};
  /** Whether GitHub merges as soon as the check is there. */
  merges = true;

  constructor(...numbers: ReadonlyArray<number>) {
    for (const number of numbers) {
      const sha = `c${number}`;
      this.pulls.set(number, {
        sha,
        approved: true,
        merged: false,
        fork: false,
      });
      this.runs.push({
        id: number * 10,
        sha,
        status: "queued",
        conclusion: null,
      });
    }
  }

  run(id: number): Run {
    const run = this.runs.find((one) => one.id === id);
    if (run === undefined) throw new Error(`no run ${id}`);
    return run;
  }

  pull(number: number) {
    const pull = this.pulls.get(number);
    if (pull === undefined) throw new Error(`no pull request ${number}`);
    return pull;
  }

  say(
    sha: string,
    state: string,
    description: string,
    run: number,
    context = "tested together",
  ) {
    const status = {
      id: this.statuses.length + 1,
      sha,
      context,
      state,
      description,
      target_url: `${ADDRESS}${run}`,
    };
    this.statuses.push(status);
    return status;
  }

  /** The last status that a run wrote on a commit. */
  last(sha: string, run: number, context = "tested together") {
    return this.statuses.findLast(
      (one) =>
        one.sha === sha &&
        one.context === context &&
        one.target_url === `${ADDRESS}${run}`,
    );
  }

  #pull(number: number) {
    const { approved, fork, merged, sha } = this.pull(number);
    return {
      number,
      state: merged ? "closed" : "open",
      merged,
      draft: false,
      auto_merge: approved ? {} : null,
      base: { ref: "main" },
      head: { sha, repo: { id: fork ? 2 : 1 } },
    };
  }

  /** Runs one of the two steps for a pull request. Without `result` it is the choice. */
  async step(
    number: number,
    {
      number: other = "",
      partner = "",
      result,
    }: {
      readonly number?: string;
      readonly partner?: string;
      readonly result?: string;
    } = {},
  ) {
    const runId = number * 10;
    const outputs: Record<string, string> = {};
    const answer = <A>(data: A) => Promise.resolve({ data });
    const listed = (run: Run) => ({
      ...run,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, run.id)).toISOString(),
    });
    const github = {
      paginate: async (
        list: (wanted: object) => Promise<{ data: unknown }>,
        wanted: object,
      ) => (await list(wanted)).data,
      rest: {
        actions: {
          getWorkflowRun: ({ run_id }: { run_id: number }) => {
            const run = this.runs.find(({ id }) => id === run_id);
            return run === undefined
              ? Promise.reject(
                  Object.assign(new Error("Not Found"), { status: 404 }),
                )
              : answer({ ...run, workflow_id: 7 });
          },
          listWorkflowRuns: ({ head_sha }: { head_sha: string }) =>
            answer({
              workflow_runs: this.runs
                .filter(({ sha }) => sha === head_sha)
                .sort((a, b) => b.id - a.id)
                .map(listed),
            }),
          listJobsForWorkflowRun: async ({ run_id }: { run_id: number }) => {
            this.jobsRead();
            const { conclusion, status } = this.run(run_id);
            // GitHub lists the job for the main branch as soon as the run waits.
            return answer({
              jobs: [
                { status, conclusion },
                { status: "completed", conclusion: "skipped" },
              ],
            });
          },
          cancelWorkflowRun: ({ run_id }: { run_id: number }) => {
            const run = this.run(run_id);
            run.status = "completed";
            run.conclusion = "cancelled";
            // GitHub ends the step in which a run cancels itself.
            return run_id === runId
              ? Promise.reject(new Error("cancelled"))
              : answer({});
          },
          reRunWorkflow: ({ run_id }: { run_id: number }) => {
            this.restarted.push(run_id);
            const run = this.run(run_id);
            run.status = "queued";
            run.conclusion = null;
            return this.startedAgain().then(() => answer({}));
          },
        },
        git: {
          createRef: ({ ref }: { ref: string }) => {
            if (this.refs.has(ref))
              return Promise.reject(
                Object.assign(new Error("Reference already exists"), {
                  status: 422,
                }),
              );
            this.refs.add(ref);
            return answer({});
          },
          deleteRef: ({ ref }: { ref: string }) =>
            this.refs.delete(`refs/${ref}`)
              ? answer({})
              : Promise.reject(new Error("Reference does not exist")),
        },
        pulls: {
          list: () =>
            answer(
              [...this.pulls.keys()]
                .filter((one) => !this.pull(one).merged)
                .map((one) => this.#pull(one)),
            ),
          get: ({ pull_number }: { pull_number: number }) =>
            answer(this.#pull(pull_number)),
        },
        repos: {
          createCommitStatus: async (status: Omit<Status, "id">) => {
            const { context, description, sha, state, target_url } = status;
            const written = this.say(
              sha,
              state,
              description,
              Number(target_url.slice(ADDRESS.length)),
              context,
            );
            this.written(written);
            // GitHub merges nothing while the newest run is cancelled.
            const newest = this.runs.findLast((run) => run.sha === sha);
            const pull = [...this.pulls.values()].find(
              (one) => one.sha === sha,
            );
            if (
              context === "test" &&
              pull !== undefined &&
              this.merges &&
              newest?.conclusion !== "cancelled"
            )
              pull.merged = true;
            return answer({});
          },
          listCommitStatusesForRef: ({ ref }: { ref: string }) =>
            answer(
              this.statuses
                .filter(
                  ({ sha, target_url }) =>
                    sha === ref &&
                    (!this.stale || target_url === `${ADDRESS}${runId}`),
                )
                .toReversed(),
            ),
        },
      },
    };
    const exec = {
      getExecOutput: (_: string, args: ReadonlyArray<string>) => {
        const joined = args.join(" ");
        const conflict = [...this.conflicts].some((pair) =>
          joined.includes(pair),
        );
        return Promise.resolve({
          stdout: "tree\n",
          exitCode: conflict ? 1 : 0,
        });
      },
    };
    const context = {
      runId,
      serverUrl: "https://github.com",
      repo: { owner: "owner", repo: "app" },
      payload: { repository: { id: 1 }, pull_request: this.#pull(number) },
    };
    const core = {
      setOutput: (name: string, value: string) => (outputs[name] = value),
      info: () => {},
      notice: () => {},
      warning: () => {},
    };
    const env = {
      BRANCH: "main",
      ...(result !== undefined && {
        CHECK: "test",
        NUMBER: other,
        PARTNER: partner,
        RESULT: result,
      }),
    };
    if (result === undefined) this.run(runId).status = "in_progress";
    const failure = await script(
      github,
      context,
      core,
      exec,
      { env },
      (done: () => void) => {
        this.tick();
        done();
      },
    ).then(() => undefined, String);
    return { outputs, failure };
  }

  /** Chooses for a pull request, and ends its tests with this result. */
  async test(number: number, result: string) {
    const { outputs } = await this.step(number);
    return this.step(number, { ...outputs, result });
  }
}

const ALONE = /^Alone from now on/u;

describe("the choice of a partner", () => {
  test("takes the one that has waited longest and says so on its commit", async () => {
    const world = new World(1, 2, 3);
    expect((await world.step(3)).outputs).toEqual({
      partner: "c1",
      number: "1",
    });
    expect(world.last("c1", 30)?.state).toBe("pending");
  });

  test.each<[string, (world: World) => void]>([
    [
      "isn't approved",
      (world) => {
        world.pull(1).approved = false;
      },
    ],
    [
      "comes from a fork",
      (world) => {
        world.pull(1).fork = true;
      },
    ],
    [
      "is already being tested",
      (world) => {
        world.run(10).status = "in_progress";
      },
    ],
    [
      "has failed",
      (world) => {
        world.runs.unshift({
          id: 5,
          sha: "c1",
          status: "completed",
          conclusion: "failure",
        });
      },
    ],
    [
      "failed together with another one",
      (world) => {
        world.say(
          "c1",
          "success",
          "Alone from now on, because it failed with #9",
          90,
        );
      },
    ],
    [
      "belongs to another run",
      (world) => {
        world.refs.add("refs/pairs/c1");
      },
    ],
    [
      "conflicts with this one",
      (world) => {
        world.conflicts.add("c3 c1");
      },
    ],
  ])("passes over one that %s", async (_, change) => {
    const world = new World(1, 2, 3);
    change(world);
    expect((await world.step(3)).outputs).toEqual({
      partner: "c2",
      number: "2",
    });
  });

  test("takes nobody when nobody waits, or after a failure in a pair", async () => {
    expect((await new World(3).step(3)).outputs).toEqual({});
    const world = new World(1, 3);
    world.say(
      "c3",
      "success",
      "Alone from now on, because it failed with #9",
      90,
    );
    expect((await world.step(3)).outputs).toEqual({});
  });

  test("gives one back that starts in the same second", async () => {
    const world = new World(1, 2, 3);
    world.run(20).status = "in_progress";
    world.written = ({ state }) => {
      if (state === "pending") world.run(10).status = "in_progress";
    };
    expect((await world.step(3)).outputs).toEqual({});
    expect(world.last("c1", 30)?.state).toBe("success");
    // Its machine was lost, so it waits once more, and another run can take it.
    world.written = () => {};
    world.run(10).status = "queued";
    expect((await world.step(2)).outputs["partner"]).toBe("c1");
  });

  test("gives one back when GitHub doesn't answer, also when its own run has already given way", async () => {
    const world = new World(1, 2, 3);
    world.run(20).status = "in_progress";
    world.jobsRead = () => {
      Object.assign(world.run(10), {
        status: "completed",
        conclusion: "cancelled",
      });
      throw new Error("Bad Gateway");
    };
    const { failure, outputs } = await world.step(3);
    expect(failure).toContain("Bad Gateway");
    expect(outputs).toEqual({});
    expect(world.last("c1", 30)?.state).toBe("success");
    expect(world.restarted).toEqual([10]);
    world.jobsRead = () => {};
    expect((await world.step(2)).outputs["partner"]).toBe("c1");
  });

  test.each<[string, (world: World) => void]>([
    [
      "the status",
      (world) => {
        world.written = ({ description }) => {
          if (description === "Tested by its own run")
            throw new Error("Bad Gateway");
        };
      },
    ],
    [
      "the new start",
      (world) => {
        world.startedAgain = () => Promise.reject(new Error("Bad Gateway"));
      },
    ],
  ])(
    "lets another run take one although GitHub refuses %s",
    async (_, refuse) => {
      const world = new World(1, 2, 3);
      world.run(20).status = "in_progress";
      world.jobsRead = () => {
        Object.assign(world.run(10), {
          status: "completed",
          conclusion: "cancelled",
        });
      };
      refuse(world);
      expect(await world.step(3)).toEqual({ outputs: {}, failure: undefined });
      world.jobsRead = () => {};
      world.written = () => {};
      world.run(10).status = "queued";
      expect((await world.step(2)).outputs["partner"]).toBe("c1");
    },
  );

  test("gives a partner to one of two runs that choose at once, also when neither sees the other's claim", async () => {
    const world = new World(1, 2, 3);
    world.stale = true;
    const chosen = await Promise.all([world.step(2), world.step(3)]);
    expect(
      chosen.filter(({ outputs }) => outputs["partner"] === "c1"),
    ).toHaveLength(1);
    expect(chosen.filter(({ outputs }) => outputs["partner"])).toHaveLength(1);
  });

  test("takes no commit twice, also after its pair was given up", async () => {
    const world = new World(1, 2, 3);
    world.run(20).status = "in_progress";
    await world.test(3, "cancelled");
    expect(world.last("c1", 30)?.state).toBe("success");
    expect((await world.step(2)).outputs).toEqual({});
  });
});

describe("a run whose commit another run tests", () => {
  const claimed = () => {
    const world = new World(1, 3);
    world.run(30).status = "in_progress";
    world.say("c1", "pending", "Tested with #3", 30);
    return world;
  };

  test("ends", async () => {
    const world = claimed();
    expect((await world.step(1)).failure).toBeDefined();
    expect(world.run(10).conclusion).toBe("cancelled");
  });

  test("goes on when the other one gives it back at once", async () => {
    const world = claimed();
    world.tick = () => world.say("c1", "success", "", 30);
    expect(await world.step(1)).toEqual({ outputs: {}, failure: undefined });
    expect(world.run(10).conclusion).toBeNull();
  });

  test("goes on when the other one gives it back in the last moment", async () => {
    const world = claimed();
    world.written = ({ description }) => {
      if (description.startsWith("Leaves")) world.say("c1", "success", "", 30);
    };
    expect((await world.step(1)).failure).toBeUndefined();
    expect(world.run(10).conclusion).toBeNull();
  });

  test("goes on when the machine of the other one is gone", async () => {
    const world = claimed();
    world.run(30).status = "completed";
    expect((await world.step(1)).failure).toBeUndefined();
  });
});

describe("the end of a pair", () => {
  test("merges the partner by its check and ends its own run", async () => {
    const world = new World(1, 3);
    expect((await world.test(3, "success")).outputs).toEqual({
      passed: "true",
    });
    expect(world.last("c1", 30, "test")?.state).toBe("success");
    expect(world.pull(1).merged).toBe(true);
    expect(world.restarted).toEqual([]);
    expect(world.run(10).conclusion).toBe("cancelled");
    expect(world.refs.size).toBe(0);
  });

  test("merges the partner too when its own run has given way", async () => {
    const world = new World(1, 3);
    const { outputs } = await world.step(3);
    await world.step(1);
    await world.step(3, { ...outputs, result: "success" });
    expect(world.pull(1).merged).toBe(true);
    // It had to wait again for the merge, and has nothing left to test after it.
    expect(world.restarted).toEqual([10]);
    expect(world.run(10).conclusion).toBe("cancelled");
  });

  test("leaves the partner's run alone while GitHub hasn't merged it", async () => {
    const world = new World(1, 3);
    world.merges = false;
    expect((await world.test(3, "success")).outputs).toEqual({
      passed: "true",
    });
    expect(world.run(10).status).toBe("queued");
  });

  test.each<[string, (world: World) => void]>([
    [
      "the partner has a new commit",
      (world) => {
        world.pull(1).sha = "new";
      },
    ],
    [
      "the partner is no longer approved",
      (world) => {
        world.pull(1).approved = false;
      },
    ],
    [
      "the first one is no longer approved",
      (world) => {
        world.pull(3).approved = false;
      },
    ],
  ])("lets neither merge by it when %s", async (_, change) => {
    const world = new World(1, 3);
    const { outputs } = await world.step(3);
    change(world);
    expect(
      (await world.step(3, { ...outputs, result: "success" })).outputs,
    ).toEqual({});
    expect(world.statuses.some(({ context }) => context === "test")).toBe(
      false,
    );
    expect(world.last("c1", 30)?.state).toBe("success");
  });

  test("has both tested alone after a failure, and only once each", async () => {
    const world = new World(1, 3);
    const { outputs } = await world.step(3);
    await world.step(1);
    expect(
      (await world.step(3, { ...outputs, result: "failure" })).outputs,
    ).toEqual({});
    expect(world.last("c1", 30)?.description).toMatch(ALONE);
    expect(world.last("c3", 30)?.description).toMatch(ALONE);
    expect(world.restarted).toEqual([10]);
    expect((await world.step(1)).outputs).toEqual({});
    expect(world.statuses.some(({ context }) => context === "test")).toBe(
      false,
    );
  });

  test.each([["success"], ["cancelled"]])(
    "ends its claim before the partner's run can start again, after %s",
    async (result) => {
      const world = new World(1, 3);
      world.merges = result === "success";
      const { outputs } = await world.step(3);
      await world.step(1);
      const again: Array<unknown> = [];
      world.startedAgain = async () => again.push(await world.step(1));
      await world.step(3, { ...outputs, result });
      expect(again).toEqual([{ outputs: {}, failure: undefined }]);
      expect(world.pull(1).merged).toBe(result === "success");
    },
  );

  test("waits for a partner that is just giving way", async () => {
    const world = new World(1, 3);
    const { outputs } = await world.step(3);
    world.run(10).status = "in_progress";
    world.say("c1", "success", "Leaves this to another run", 10);
    world.tick = () =>
      Object.assign(world.run(10), {
        status: "completed",
        conclusion: "cancelled",
      });
    await world.step(3, { ...outputs, result: "failure" });
    expect(world.restarted).toEqual([10]);
  });

  test("gives the partner back without a mark when a new commit ends the run", async () => {
    const world = new World(1, 3);
    const { outputs } = await world.step(3);
    await world.step(1);
    await world.step(3, { ...outputs, result: "cancelled" });
    expect(world.restarted).toEqual([10]);
    expect(
      world.statuses.some(({ description }) => ALONE.test(description)),
    ).toBe(false);
  });

  test("is made good by the next run when the machine was lost", async () => {
    const world = new World(1, 2, 3);
    await world.step(3);
    await world.step(1);
    Object.assign(world.run(30), {
      status: "completed",
      conclusion: "failure",
    });
    await world.step(2);
    expect(world.restarted).toEqual([10]);
    expect(world.last("c1", 30)?.state).toBe("success");
  });
});

describe("the end of a test alone", () => {
  test("counts a pass, and keeps others from a commit that failed", async () => {
    expect((await new World(3).test(3, "success")).outputs).toEqual({
      passed: "true",
    });
    const world = new World(3);
    expect((await world.test(3, "failure")).outputs).toEqual({
      failed: "true",
    });
    expect(world.last("c3", 30)?.description).toMatch(ALONE);
    expect((await new World(3).test(3, "none")).outputs).toEqual({});
  });
});

describe("the jobs of effect-verify-pairs.yml", () => {
  const { "effect-verify": alone, main, pair } = jobs;
  const github = (
    event_name: string,
    auto_merge: object | null,
    from = "app",
  ) => ({
    event_name,
    ref: "refs/heads/main",
    repository: "app",
    event: {
      pull_request: { auto_merge, head: { repo: { full_name: from } } },
    },
  });
  const inputs = { branch: "main" };

  test("are what the build makes from the two sources", () => {
    expect(makePairs(SOURCE, EXTRA)).toEqual(
      Result.succeed(read(path.join(WORKFLOWS, WORKFLOW))),
    );
  });

  test("pair only approved pull requests of this repository", () => {
    const runs = (...args: Parameters<typeof github>) =>
      Boolean(
        JSON.parse(
          evaluate(pair?.if ?? "", { github: github(...args) }).replace(
            "[object Object]",
            "true",
          ),
        ),
      );
    expect(runs("pull_request", {})).toBe(true);
    expect(runs("pull_request", null)).toBe(false);
    expect(runs("pull_request", {}, "fork")).toBe(false);
    expect(runs("push", {})).toBe(false);
  });

  test("test a pull request alone unless the job before says that it passed", () => {
    const runs = (passed: string, event = "pull_request") =>
      evaluate(alone?.if ?? "", {
        github: github(event, {}),
        inputs,
        needs: { pair: { outputs: { passed } } },
      });
    expect(pair?.["continue-on-error"]).toBe(true);
    expect(alone?.needs).toBe("pair");
    expect(runs("")).toBe("true");
    expect(runs("true")).toBe("false");
    // A push has its own job.
    expect(runs("", "push")).toBe("false");
    const [fail] = alone?.steps ?? [];
    expect(alone?.env).toEqual({ FAILED: "${{ needs.pair.outputs.failed }}" });
    expect(evaluate(fail?.if ?? "", { env: { FAILED: "true" } })).toBe("true");
    expect(evaluate(fail?.if ?? "", { env: { FAILED: "" } })).toBe("false");
    expect(fail?.run).toContain("exit 1");
    // Nothing is set up then, so the last command would only add a failure of its own.
    const last = alone?.steps?.find(
      ({ name }) => name === "Run the last command of a pull request",
    );
    for (const [FAILED, wanted] of [
      ["true", "false"],
      ["", "true"],
    ] as const)
      expect(
        evaluate(last?.if ?? "", {
          env: { FAILED },
          github: github("pull_request", {}),
          inputs: { "pull-request-command": "check" },
        }),
      ).toBe(wanted);
  });

  test("run the same steps, and give the end of a pair every result", () => {
    const names = (job: typeof pair) =>
      (job?.steps ?? []).map(({ name }) => name);
    const [, ...own] = names(alone);
    expect(names(main)).toEqual(names(alone));
    const added = names(pair).filter((name) => !own.includes(name));
    expect(names(pair).filter((name) => own.includes(name))).toEqual(own);
    expect(added).toEqual([
      "Choose a pull request to test together with this one",
      "Merge the other pull request too, or have it tested alone",
    ]);
    expect(names(pair).at(-1)).toBe(added[1]);
    expect(pair?.steps?.at(-1)?.if).toBe("${{ always() }}");
    expect(pair?.outputs).toEqual({
      passed: "${{ steps.end.outputs.passed }}",
      failed: "${{ steps.end.outputs.failed }}",
    });
  });

  test.each([
    "Run the first command of a pull request",
    "Run the last command of a pull request",
  ])("%s: it hears which pull requests they test", (step) => {
    const numbers = [pair, alone].map(
      (job) =>
        job?.steps?.find(({ name }) => name === step)?.env?.["PULL_REQUESTS"],
    );
    const own = "${{ github.event.pull_request.number }}";
    expect(numbers).toEqual([`${own} \${{ steps.pair.outputs.number }}`, own]);
  });
});

describe("the merge of both pull requests", () => {
  const merge = readStep(
    WORKFLOW,
    "pair",
    "Merge the pull request into the newest main",
  );
  const clone = () => {
    const box = new Sandbox({ a: "" });
    const main = box.commit();
    const heads = ["one", "two"].map((name) => {
      box.git("switch", "-q", "-c", name, main);
      box.write({ [name]: name });
      return box.commit();
    });
    box.git("update-ref", "refs/remotes/origin/main", main);
    const run = (partner = "") =>
      box.run(["bash", "-e", "-c", merge.run ?? ""], {
        BASE: "origin/main",
        MAIN: "origin/main",
        HEAD_SHA: heads[0] ?? "",
        PARTNER: partner,
        GITHUB_ENV: path.join(box.root, ".git/env"),
      });
    return { box, heads, main, run };
  };

  test("keeps main as the first parent, and names both for the record", () => {
    const { box, heads, main, run } = clone();
    using _ = box;
    const ran = run(heads[1]);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(box.git("rev-parse", "HEAD^1", "HEAD^2^1", "HEAD^2^2")).toBe(
      [main, ...heads].join("\n"),
    );
    expect(box.read("one") + box.read("two")).toBe("onetwo");
    expect(box.read(".git/env")).toBe(`EFFECT_TESTS_PAIR=${heads.join(" ")}\n`);
  });

  test("takes the pull request alone without a partner", () => {
    const { box, heads, run } = clone();
    using _ = box;
    expect(run().exitCode).toBe(0);
    expect(box.git("rev-parse", "HEAD^2")).toBe(heads[0]);
    expect(box.read("two") + box.read(".git/env")).toBe("");
  });
});
