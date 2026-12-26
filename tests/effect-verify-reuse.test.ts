import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { Predicate } from "effect";
import { Sandbox } from "./sandbox.ts";
import { evaluate, readAction, readStep, readWorkflow } from "./workflow.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const WORKFLOW = "effect-verify.yml";
const { jobs, permissions } = readWorkflow(WORKFLOW);
const pullRequest = jobs["effect-verify"];
const main = jobs["main"];
const step = (name: string) => readStep(WORKFLOW, "effect-verify", name);

describe("the two jobs of effect-verify.yml", () => {
  const runs = (job: typeof main, event_name: string, ref: string) =>
    evaluate(job?.if ?? "", {
      github: { event_name, ref },
      inputs: { branch: "main" },
    });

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
      const results = String(use?.with?.["results"]);
      expect(
        JSON.parse(results.replace("${{ job.status }}", "failure")),
      ).toEqual({ verify: { result: "failure" } });
    }
  });

  test("report from a job of its own when the run on main never got to its end", () => {
    const issue = jobs["issue"];
    const runs = (result: string, reported = "", report = true) =>
      evaluate(issue?.if ?? "", {
        inputs: { report },
        needs: { main: { result, outputs: { reported } } },
      });
    expect(issue?.needs).toBe("main");
    // Without `always()`, a failed job would skip it.
    expect(issue?.if).toMatch(/^\$\{\{ always\(\) && /u);
    for (const result of ["failure", "cancelled", "success"]) {
      expect(runs(result), result).toBe("true");
      expect(runs(result, "true"), result).toBe("false");
      expect(runs(result, "", false), result).toBe("false");
    }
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

  test("start the caller's own commands only when they are given, and the last one only for a pull request", () => {
    const starts = (name: string, event_name: string, inputs: object) =>
      evaluate(step(name).if ?? "", {
        inputs,
        github: { event_name },
        cancelled: () => false,
      });
    const last = "Run the last command of a pull request";
    const given = { "pull-request-command": "true" };
    expect(starts(last, "pull_request", given)).toBe("true");
    expect(starts(last, "push", given)).toBe("false");
    expect(starts(last, "pull_request", { "pull-request-command": "" })).toBe(
      "false",
    );
    const faults = "Run planted-fault verification";
    expect(starts(faults, "push", { "run-faults": true })).toBe("true");
    expect(starts(faults, "push", { "run-faults": false })).toBe("false");
  });

  test("nothing hides a failure, except of the files for later runs", () => {
    const hiding = main?.steps?.filter(
      (one) => one["continue-on-error"] !== undefined,
    );
    expect(hiding?.map(({ name }) => name)).toEqual([
      "Keep what has passed",
      "Keep what holds on main",
    ]);
  });
});

describe("the merge into the newest main", () => {
  const merge = (box: Sandbox, base: string, head: string) =>
    box.run(
      [
        "bash",
        "-e",
        "-c",
        step("Merge the pull request into the newest main").run ?? "",
      ],
      { BASE: `origin/${base}`, MAIN: "origin/main", HEAD_SHA: head },
    );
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
});

/** A zip as GitHub serves it: written as a stream, so only its directory holds the sizes. */
function zip(text: string, packed: boolean): Uint8Array {
  const plain = Buffer.from(text);
  const data = packed ? deflateRawSync(plain) : plain;
  const name = Buffer.from("passed.json");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(packed ? 8 : 0, 8);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(4, 28);
  const sizes = Buffer.alloc(16);
  sizes.writeUInt32LE(0x08074b50, 0);
  sizes.writeUInt32LE(crc32(plain), 4);
  sizes.writeUInt32LE(data.length, 8);
  sizes.writeUInt32LE(plain.length, 12);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(packed ? 8 : 0, 10);
  entry.writeUInt32LE(crc32(plain), 16);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(plain.length, 24);
  entry.writeUInt16LE(name.length, 28);
  const start = local.length + name.length + 4 + data.length + sizes.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(entry.length + name.length, 12);
  end.writeUInt32LE(start, 16);
  return Buffer.concat([
    local,
    name,
    Buffer.alloc(4),
    data,
    sizes,
    entry,
    name,
    end,
  ]);
}

type Script = (...args: ReadonlyArray<unknown>) => Promise<void>;
const isScript = (value: unknown): value is { readonly default: Script } =>
  Predicate.hasProperty(value, "default") &&
  Predicate.isFunction(value.default);

interface Artifact {
  readonly id: number;
  readonly name: string;
  readonly run: number;
  readonly expired?: boolean;
  readonly from?: number;
  /** The repository that the run belongs to. */
  readonly into?: number;
  readonly branch?: string;
  readonly created?: string;
  readonly text: string;
}

/** A run on main, as GitHub lists it. */
interface Listed {
  readonly id: number;
  readonly event?: string;
  readonly conclusion: string | null;
  readonly run_attempt?: number;
}

describe("the search for what has passed before", () => {
  const TREE = "a".repeat(40);
  const system = `${process.platform}-${process.arch}`;
  const hash = (settings: string) =>
    createHash("sha256").update(settings).digest("hex").slice(0, 12);
  const own = `passed---${system}-${hash("docs off")}-${TREE}`;
  const record = (tree = TREE, on = system) =>
    JSON.stringify({ tree, system: on, passed: [] });

  const search = async (
    event: string,
    artifacts: ReadonlyArray<Artifact>,
    {
      affected = "",
      broken = "",
      folder = ".",
      packed = true,
      runs = [],
      settings = "docs off",
    }: {
      readonly affected?: string;
      /** The call that GitHub gives no answer to. */
      readonly broken?: string;
      readonly folder?: string;
      readonly packed?: boolean;
      readonly runs?: ReadonlyArray<Listed>;
      readonly settings?: string;
    } = {},
  ) => {
    using box = new Sandbox({});
    const outputs: Record<string, string> = {};
    const env: Record<string, string> = {};
    const said: Array<string> = [];
    const asked: Array<string> = [];
    const list = (found: ReadonlyArray<Artifact>) => ({
      data: {
        artifacts: found.map(
          ({
            branch = "topic",
            created = "2026-01-01T00:00:00Z",
            expired = false,
            from = 1,
            id,
            into = 1,
            name,
            run,
          }) => ({
            id,
            name,
            expired,
            created_at: created,
            workflow_run: {
              id: run,
              head_branch: branch,
              repository_id: into,
              head_repository_id: from,
            },
          }),
        ),
      },
    });
    const answer = <A>(name: string, value: A): Promise<A> => {
      asked.push(name);
      return name === broken
        ? Promise.reject(new Error("Bad gateway"))
        : Promise.resolve(value);
    };
    const github = {
      rest: {
        actions: {
          listArtifactsForRepo: ({ name }: { name: string }) =>
            answer("same", list(artifacts.filter((one) => one.name === name))),
          getWorkflowRun: () => answer("run", { data: { workflow_id: 7 } }),
          listWorkflowRuns: ({ branch }: { branch: string }) =>
            answer(`runs of ${branch}`, {
              data: {
                workflow_runs:
                  branch === "topic"
                    ? [9, 8, 7].map((id) => ({ id }))
                    : runs.map(
                        ({ event = "push", run_attempt = 1, ...run }) => ({
                          ...run,
                          event,
                          run_attempt,
                          head_sha: `commit${run.id}`,
                        }),
                      ),
              },
            }),
          listWorkflowRunArtifacts: ({ run_id }: { run_id: number }) =>
            answer(
              `run ${run_id}`,
              list(artifacts.filter(({ run }) => run === run_id)),
            ),
          downloadArtifact: ({ artifact_id }: { artifact_id: number }) => {
            const text =
              artifacts.find(({ id }) => id === artifact_id)?.text ?? "";
            const bytes = zip(text, packed);
            return answer("download", {
              data: bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              ),
            });
          },
        },
      },
    };
    const context = {
      repo: { owner: "owner", repo: "app" },
      runId: 9,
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
      info: (line: string) => said.push(line),
    };
    const exec = {
      getExecOutput: () => Promise.resolve({ stdout: `${TREE}\n` }),
    };
    const code = String(step("Find what has passed before").with?.["script"]);
    const loaded: unknown = await import(
      `data:text/javascript;base64,${Buffer.from(
        `export default async (github, context, core, exec, require, process) => {${code}\n}`,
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
          RUNNER_TEMP: box.root,
          SETTINGS: settings,
        },
      },
    );
    const earlier = env["EFFECT_TESTS_EARLIER"] ?? "";
    const read = (inside: string) =>
      fs
        .readdirSync(path.join(earlier, inside), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name }) => name)
        .sort()
        .map((name): readonly [string, string] => [
          name,
          fs.readFileSync(path.join(earlier, inside, name), "utf8"),
        ]);
    const onMain = fs.existsSync(path.join(earlier, "main"))
      ? Object.fromEntries(read("main"))
      : undefined;
    const files = read("").map(([, text]) => text);
    return { outputs, env, files, onMain, said: said.join("\n"), asked };
  };

  test.each([true, false])(
    "finds the record of this very content for main (packed: %s)",
    async (packed) => {
      const artifacts = [{ id: 1, run: 3, name: own, text: record() }];
      const { asked, env, files, outputs } = await search("push", artifacts, {
        packed,
      });
      expect(outputs).toEqual({ name: own, same: "true" });
      expect(files).toEqual([record()]);
      expect(asked).toEqual(["same", "download"]);
      // The command reads the folder's files, and must not take the new record for an earlier one.
      const [folder = "", next = ""] = [
        env["EFFECT_TESTS_EARLIER"],
        env["EFFECT_TESTS_RECORD"],
      ];
      expect(path.dirname(path.dirname(next))).toBe(folder);
    },
  );

  test("adds the earlier pushes and tries of a pull request, the newest first, each once", async () => {
    const name = own.replace(TREE, "b".repeat(40));
    const artifacts = [
      { id: 1, run: 7, name, text: record("old") },
      { id: 2, run: 8, name: own, text: record() },
      { id: 3, run: 8, name: "screenshots", text: "no" },
      { id: 4, run: 8, name: name.replace(system, "other-x64"), text: "no" },
      { id: 5, run: 9, name, text: record("first try") },
    ];
    const found = await search("pull_request", artifacts);
    expect(found.files).toEqual([record(), record("first try"), record("old")]);
    expect(found.outputs["same"]).toBe("true");
    expect(found.asked).toContain("runs of topic");
    const others = await search("pull_request", artifacts.slice(0, 1));
    expect(others.outputs["same"]).toBe("false");
    expect(others.files).toEqual([record("old")]);
  });

  test("takes nothing from a fork or that has expired", async () => {
    const text = record();
    const { files, outputs } = await search("push", [
      { id: 1, run: 3, name: own, text, from: 2 },
      { id: 2, run: 4, name: own, text, expired: true },
      { id: 3, run: 5, name: own, text, into: 2 },
    ]);
    expect(files).toEqual([]);
    expect(outputs["same"]).toBe("false");
  });

  test("asks nothing for a run by hand, which still names its own record", async () => {
    const artifacts = [{ id: 1, run: 3, name: own, text: record() }];
    const { asked, outputs } = await search("workflow_dispatch", artifacts);
    expect(asked).toEqual([]);
    expect(outputs).toEqual({ name: own });
  });

  test.each([
    ["GitHub gives no answer", { broken: "same" }, record()],
    ["a record is broken", {}, "{"],
  ])("lets everything run when %s", async (_, options, text) => {
    const artifacts = [{ id: 1, run: 3, name: own, text }];
    const { outputs, said } = await search("push", artifacts, options);
    expect(outputs).toEqual({ name: own });
    expect(said).toContain("so more tests run");
  });

  test("keeps the records of two folders apart", async () => {
    const { outputs } = await search("push", [], { folder: "apps/web" });
    expect(outputs["name"]).toBe(
      `passed-apps-web-${system}-${hash("docs off")}-${TREE}`,
    );
  });

  test("takes nothing from a run with other checks, such as a rerun with an older CI file", async () => {
    const artifacts = [{ id: 1, run: 9, name: own, text: record() }];
    for (const event of ["push", "pull_request"]) {
      const { files, outputs } = await search(event, artifacts, {
        settings: "docs on",
      });
      expect(files).toEqual([]);
      expect(outputs["same"]).toBe("false");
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

  test("hands over the names and the file that the command writes", () => {
    const find = step("Find what has passed before");
    expect(find.if).toBe(step("Run the tests that have to run").if);
    for (const [name, output] of [
      ["Keep what has passed", "name"],
      ["Keep what holds on main", "main"],
    ] as const) {
      const keep = step(name);
      expect(keep.with).toMatchObject({
        name: `\${{ steps.${find.id}.outputs.${output} }}`,
        path: "${{ env.EFFECT_TESTS_RECORD }}",
        "if-no-files-found": "ignore",
        overwrite: true,
      });
      // A failed run's file counts for the next push too.
      expect(keep.if).toBe(
        `\${{ always() && steps.${find.id}.outputs.${output} != '' }}`,
      );
    }
    const report = step("Open, update or close the issue");
    expect(report.with?.["chosen-at"]).toBe("${{ env.TESTS_CHOSEN_AT }}");
  });

  describe("on main, when a push may leave out what no change reaches", () => {
    const name = `main-${system}--`;
    const kept = (id: number, more: Partial<Artifact> = {}): Artifact => ({
      id,
      run: id,
      name,
      branch: "main",
      created: `2026-01-01T00:00:${id + 10}Z`,
      text: `{"id":${id}}`,
      ...more,
    });
    const passed = (id: number): Listed => ({ id, conclusion: "success" });

    test("fetches the ten newest files of main, the newest first", async () => {
      // GitHub doesn't sort them by their time.
      const artifacts = [3, 12, 1, 7, 2, 11, 4, 10, 5, 9, 6, 8].map((id) =>
        kept(id),
      );
      const { env, files, onMain, outputs } = await search("push", artifacts, {
        affected: "true",
        runs: artifacts.map(({ run }) => passed(run)),
      });
      expect(outputs).toEqual({ name: own, main: name, same: "false" });
      expect(files).toEqual([]);
      expect(onMain).toEqual({
        lost: "",
        ...Object.fromEntries(
          [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((id, index) => [
            `${index + 1}.json`,
            `{"id":${id}}`,
          ]),
        ),
      });
      expect(Date.parse(env["TESTS_CHOSEN_AT"] ?? "")).toBeGreaterThan(
        Date.now() - 60_000,
      );
      // The name of the file leaves these out, so the command has to compare them.
      expect(env["EFFECT_TESTS_SETTINGS"]).toBe(hash("docs off"));
    });

    test("takes nothing from another branch, a fork or another system, or that has expired", async () => {
      const { onMain } = await search(
        "push",
        [
          kept(1, { branch: "topic" }),
          kept(2, { from: 2 }),
          kept(3, { expired: true }),
          kept(4, { name: "main-other-x64--" }),
        ],
        { affected: "true" },
      );
      expect(onMain).toEqual({ lost: "" });
    });

    test("names the failed runs whose file is gone or can be from another try", async () => {
      const { onMain } = await search(
        "push",
        [kept(2), kept(4), kept(7), kept(8, { expired: true })],
        {
          affected: "true",
          runs: [
            { id: 1, conclusion: "failure" },
            { id: 2, conclusion: "failure" },
            { id: 3, conclusion: "timed_out", event: "schedule" },
            // The tries before these failed.
            { id: 4, conclusion: "success", run_attempt: 2 },
            { id: 5, conclusion: null, run_attempt: 2 },
            { id: 6, conclusion: null },
            // A newer run replaced it while it waited, so it tested nothing.
            { id: 7, conclusion: "cancelled" },
            { id: 8, conclusion: "failure" },
            { id: 10, conclusion: "failure", event: "pull_request" },
            passed(11),
          ],
        },
      );
      expect(onMain?.["lost"]).toBe(
        "commit1\ncommit3\ncommit4\ncommit5\ncommit8\n",
      );
    });

    test("reads what this very run failed in its try before", async () => {
      const runs = [{ id: 9, conclusion: null, run_attempt: 2 }];
      const options = { affected: "true", runs };
      const again = await search("push", [kept(9)], options);
      expect(again.onMain).toEqual({ lost: "", "1.json": '{"id":9}' });
      const without = await search("push", [], options);
      expect(without.onMain).toEqual({ lost: "commit9\n" });
    });

    test("fetches the file of each failed run, however many are newer", async () => {
      const artifacts = Array.from({ length: 13 }, (_, id) => kept(id + 20));
      const { onMain } = await search("push", artifacts, {
        affected: "true",
        runs: artifacts.map(({ run }) => ({
          id: run,
          conclusion: run === 21 ? "failure" : "success",
        })),
      });
      expect(Object.keys(onMain ?? {})).toHaveLength(12);
      expect(onMain?.["11.json"]).toBe('{"id":21}');
      expect(onMain?.["lost"]).toBe("");
    });

    test("leaves its list of failed runs away when GitHub gives no whole answer", async () => {
      for (const broken of ["download", "runs of main"]) {
        const { onMain, outputs, said } = await search("push", [kept(1)], {
          affected: "true",
          broken,
        });
        expect(onMain?.["lost"]).toBeUndefined();
        expect(outputs).toMatchObject({ main: name });
        expect(said).toContain("so more tests run");
      }
    });

    test("names the file of a daily run, which asks for nothing", async () => {
      const { asked, env, onMain, outputs } = await search(
        "schedule",
        [kept(1)],
        { affected: "true" },
      );
      expect(asked).toEqual([]);
      expect(onMain).toBeUndefined();
      expect(outputs).toEqual({ name: own, main: name });
      expect(env["TESTS_CHOSEN_AT"]).toBeDefined();
    });

    test("does none of this when it is off", async () => {
      const { asked, env, onMain, outputs } = await search("push", [kept(1)], {
        affected: "false",
      });
      expect(asked).toEqual(["same"]);
      expect(onMain).toBeUndefined();
      expect(outputs).toEqual({ name: own, same: "false" });
      expect(env["TESTS_CHOSEN_AT"]).toBeUndefined();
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
