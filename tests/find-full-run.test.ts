import { describe, expect, test } from "vite-plus/test";
import { Predicate } from "effect";
import { readAction, readWorkflow } from "./workflow.ts";

type Script = (...args: ReadonlyArray<unknown>) => Promise<void>;
const isScript = (value: unknown): value is { readonly default: Script } =>
  Predicate.hasProperty(value, "default") &&
  Predicate.isFunction(value.default);
const code = String(readAction("find-full-run").step.with?.["script"]);
const loaded: unknown = await import(
  `data:text/javascript;base64,${Buffer.from(
    `export default async (github, context, core, setTimeout, Date) => {${code}\n}`,
  ).toString("base64")}`
);
if (!isScript(loaded)) throw new Error("the script did not load");
const script = loaded.default;

const ON_MAIN = `verify / ${readWorkflow("effect-verify.yml").jobs["main"]?.name}`;

interface Other {
  readonly at: string;
  readonly event?: string;
  readonly branch?: string;
  readonly status?: string;
  /** What GitHub says about the job that tests, or null while it runs. Without it, the run has no jobs yet. */
  readonly job?: string | null;
}

/** Runs the script for a scheduled run that GitHub started at `at`, beside these other runs. */
async function look(
  others: ReadonlyArray<Other>,
  {
    at = "2026-12-31T12:00:00Z",
    now = at,
    cron = "22 4 * * *",
    event = "schedule",
    attempt = 1,
    broken = "",
    branch = "main",
  }: {
    readonly at?: string;
    readonly now?: string;
    readonly cron?: string;
    readonly event?: string;
    readonly attempt?: number;
    readonly broken?: string;
    readonly branch?: string;
  } = {},
) {
  let time = Date.parse(now);
  const outputs: Record<string, string> = {};
  const said: Array<string> = [];
  let asked = 0;
  class Clock extends Date {
    static override now = () => time;
  }
  const answer = (name: string, data: unknown) => {
    asked += 1;
    return broken === name
      ? Promise.reject(new Error("Bad gateway"))
      : Promise.resolve({ data });
  };
  const github = {
    paginate: async (
      list: (options: unknown) => Promise<{ data: { jobs: unknown } }>,
      options: unknown,
    ) => (await list(options)).data.jobs,
    rest: {
      actions: {
        getWorkflowRun: () =>
          answer("run", {
            created_at: at,
            run_attempt: attempt,
            workflow_id: 7,
          }),
        listWorkflowRuns: (options: {
          workflow_id: number;
          event: string;
          branch: string;
          created: string;
        }) => {
          expect(options.workflow_id).toBe(7);
          const since = Date.parse(options.created.replace(/^>=/u, ""));
          return answer("runs", {
            workflow_runs: others.flatMap((other, id) =>
              Date.parse(other.at) <= time &&
              Date.parse(other.at) >= since &&
              (other.event ?? "workflow_dispatch") === options.event &&
              (other.branch ?? "main") === options.branch
                ? [
                    {
                      id,
                      status: other.status ?? "completed",
                      html_url: `run ${id}`,
                    },
                  ]
                : [],
            ),
          });
        },
        listJobsForWorkflowRun: ({ run_id }: { run_id: number }) => {
          const job = others[run_id]?.job;
          return answer("jobs", {
            jobs:
              job === undefined
                ? []
                : [
                    { name: "lint", conclusion: "success" },
                    { name: ON_MAIN, conclusion: job },
                  ],
          });
        },
      },
    },
  };
  await script(
    github,
    {
      eventName: event,
      payload: { schedule: cron },
      ref: `refs/heads/${branch}`,
      repo: { owner: "owner", repo: "app" },
      runId: 99,
    },
    {
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
      },
      info: (text: string) => said.push(text),
      notice: (text: string) => said.push(text),
    },
    (done: () => void, ms: number) => {
      time += ms;
      done();
    },
    Clock,
  );
  const waited = (time - Date.parse(now)) / 1000;
  return { found: outputs["found"], said: said.join("\n"), asked, waited };
}

describe("a scheduled run looks for a full run by hand", () => {
  test.each<[string, Other, string]>([
    ["passed", { at: "2026-12-31T04:26:00Z", job: "success" }, "true"],
    ["failed", { at: "2026-12-31T04:26:00Z", job: "failure" }, "true"],
    [
      "still tests",
      { at: "2026-12-31T04:26:00Z", status: "in_progress", job: null },
      "true",
    ],
    [
      "waits and has no jobs",
      { at: "2026-12-31T04:26:00Z", status: "queued" },
      "true",
    ],
    [
      "started at the planned second",
      { at: "2026-12-31T04:22:00Z", job: "success" },
      "true",
    ],
    [
      "started before the planned time",
      { at: "2026-12-31T04:21:59Z", job: "success" },
      "false",
    ],
    [
      "was cancelled in its tests",
      { at: "2026-12-31T04:26:00Z", job: "cancelled" },
      "false",
    ],
    [
      "was cancelled before it had jobs",
      { at: "2026-12-31T04:26:00Z" },
      "false",
    ],
    [
      "left the tests out",
      { at: "2026-12-31T04:26:00Z", status: "in_progress", job: "skipped" },
      "false",
    ],
    [
      "was a push",
      { at: "2026-12-31T04:26:00Z", event: "push", job: "success" },
      "false",
    ],
    [
      "was for another branch",
      { at: "2026-12-31T04:26:00Z", branch: "topic", job: "success" },
      "false",
    ],
  ])("one that %s", async (_, other, found) => {
    expect((await look([other])).found).toBe(found);
  });

  test("goes past one that doesn't count", async () => {
    const { found, said } = await look([
      { at: "2026-12-31T05:00:00Z", job: "cancelled" },
      { at: "2026-12-31T04:26:00Z", job: "success" },
    ]);
    expect(found).toBe("true");
    expect(said).toContain("run 1");
  });

  test("takes the planned time of the day before when GitHub starts it after midnight", async () => {
    const options = { at: "2027-01-01T02:00:00Z", cron: "0 23 * * *" };
    const at = (time: string) => look([{ at: time, job: "success" }], options);
    expect((await at("2026-12-31T23:03:00Z")).found).toBe("true");
    expect((await at("2026-12-31T22:59:00Z")).found).toBe("false");
  });

  test("on a branch with another name", async () => {
    const other = {
      at: "2026-12-31T04:26:00Z",
      branch: "release/a",
      job: "success",
    };
    expect((await look([other], { branch: "release/a" })).found).toBe("true");
  });

  test("finds one that started a little later than itself, and then stops waiting", async () => {
    const late = { status: "queued" };
    const near = await look([{ ...late, at: "2026-12-31T12:00:50Z" }]);
    expect(near).toMatchObject({ found: "true", waited: 60 });
    const far = await look([{ ...late, at: "2026-12-31T12:05:00Z" }]);
    expect(far).toMatchObject({ found: "false", waited: 120 });
  });

  test("doesn't wait when it got its machine late", async () => {
    const now = "2026-12-31T12:30:00Z";
    expect(await look([], { now })).toMatchObject({
      found: "false",
      waited: 0,
    });
  });

  test.each(["run", "runs", "jobs"])(
    "tests everything when GitHub doesn't answer about the %s",
    async (broken) => {
      const { found, said } = await look(
        [{ at: "2026-12-31T04:26:00Z", job: "success" }],
        { broken },
      );
      expect(found).toBe("false");
      expect(said).toContain("so everything runs: Bad gateway");
    },
  );

  test.each([
    ["started again", { attempt: 2 }, 1, "started this run again"],
    ["every hour", { cron: "22 * * * *" }, 1, "no single time"],
    ["at two hours", { cron: "22 4,16 * * *" }, 1, "no single time"],
    ["at two minutes", { cron: "2,22 4 * * *" }, 1, "no single time"],
    ["without a schedule", { cron: "" }, 1, "no single time"],
    ["by hand", { event: "workflow_dispatch" }, 0, ""],
  ])("tests everything in a run %s", async (_, options, asked, why) => {
    const others = [{ at: "2026-12-31T04:26:00Z", job: "success" }];
    const { said, ...rest } = await look(others, options);
    expect(rest).toMatchObject({ found: "false", asked });
    expect(said).toContain(why);
  });
});
