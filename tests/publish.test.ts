import { describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Schema } from "effect";
import { readWorkflow, WORKFLOWS } from "./workflow.ts";

const guard = "./.github/actions/require-tested";
const revision = "ab".repeat(20);
const other = "cd".repeat(20);
const action = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  runs: Schema.Struct({
    using: Schema.Literal("composite"),
    steps: Schema.Tuple([
      Schema.Struct({
        uses: Schema.String,
        with: Schema.Struct({ script: Schema.String }),
      }),
    ]),
  }),
});

interface Release {
  readonly checkout?: string;
  readonly ref?: string;
  readonly current?: string;
  readonly tested?: string;
  readonly unavailable?: "checkout" | "release" | "tested";
}

async function check({
  checkout = revision,
  ref = "refs/tags/v1.0.0",
  current = revision,
  tested = revision,
  unavailable,
}: Release): Promise<void> {
  const file = join(WORKFLOWS, "../../", guard, "action.yml");
  const source = Bun.YAML.parse(readFileSync(file, "utf8"));
  const [step] = Schema.decodeUnknownSync(action, {
    onExcessProperty: "error",
  })(source).runs.steps;
  expect(step.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/u);
  const repo = { owner: "owner", repo: "package" };
  const requireRead = (name: string) => {
    if (unavailable === name) throw new Error(`${name} unavailable`);
  };
  const exec = {
    getExecOutput: (command: string, args: ReadonlyArray<string>) => {
      expect([command, ...args]).toEqual([
        "git",
        "rev-parse",
        "--verify",
        "HEAD",
      ]);
      requireRead("checkout");
      return { stdout: checkout + "\n" };
    },
  };
  const github = {
    rest: {
      repos: {
        getCommit: (input: unknown) => {
          expect(input).toEqual({ ...repo, ref });
          requireRead("release");
          return { data: { sha: current } };
        },
      },
      git: {
        getRef: (input: unknown) => {
          expect(input).toEqual({ ...repo, ref: "heads/tested" });
          requireRead("tested");
          return {
            data: { ref: "refs/heads/tested", object: { sha: tested } },
          };
        },
      },
    },
  };
  await runInNewContext(`(async () => { ${step.with.script} })()`, {
    exec,
    github,
    context: { repo, ref, sha: revision },
  });
}

describe("npm release", () => {
  test("requires a tested checkout immediately before publishing", () => {
    const steps = readWorkflow("publish.yml").jobs["publish"]?.steps ?? [];
    const publish = steps.findIndex((step) =>
      step.run?.startsWith("npm publish"),
    );
    expect(publish).toBeGreaterThan(0);
    expect(steps[publish - 1]?.uses).toBe(guard);
    expect(steps[publish - 1]?.if).toBeUndefined();
    expect(steps[publish - 1]?.["continue-on-error"]).toBeUndefined();
    expect(steps[publish]?.if).toBeUndefined();
    expect(
      steps
        .slice(0, publish)
        .some((step) => step.run?.includes("bun run verify:faults")),
    ).toBe(true);
  });

  test.each(["refs/tags/v1.0.0", "refs/heads/main"])(
    "a tested revision on %s passes",
    async (ref) => {
      await check({ ref });
    },
  );

  test.each(["checkout", "release", "tested"] as const)(
    "a failed %s lookup stops the release",
    async (unavailable) => {
      expect(await check({ unavailable }).then(() => "", String)).toContain(
        `${unavailable} unavailable`,
      );
    },
  );

  test.each([
    { checkout: other },
    { current: other },
    { tested: other },
    { current: other, checkout: other, tested: other },
    { checkout: "" },
    { current: "" },
    { tested: "" },
    { ref: "" },
  ])("rejects a stale or empty revision %j", async (input) => {
    expect(await check(input).then(() => "", String)).toContain(
      "must all point",
    );
  });
});
