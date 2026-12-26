import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import { DoctorFileSystem, inspectRepository } from "../src/doctor.ts";
import { DoctorGitHub } from "../src/github.ts";
import { makeMemoryFs } from "./memory-fs.ts";
import { Sandbox } from "./sandbox.ts";

vi.setConfig({ testTimeout: 60_000 });

interface Failure {
  readonly status: number;
  readonly message: string;
}
type Answer = Failure | { readonly body: unknown };

/** Answers `gh api` from `gh.json` as GitHub does, one page at a time for a list. */
const GH = `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const answers = JSON.parse(readFileSync("gh.json", "utf8"));
const url = new URL(args.at(-1), "https://api.github.com/");
const answer = args[0] === "api" ? answers[url.pathname.slice(1)] : undefined;
const { status, message, body } =
  answer ?? { status: 500, message: "The test has no answer for " + args.join(" ") };
if (status !== undefined) {
  console.log(JSON.stringify({ message, status: String(status) }));
  console.error("gh: " + message + " (HTTP " + status + ")");
  process.exit(1);
}
const size = Number(url.searchParams.get("per_page") ?? 30);
const start = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
console.log(JSON.stringify(Array.isArray(body) ? body.slice(start, start + size) : body));
`;

const REPO = "repos/example/app";
const NOT_PROTECTED: Failure = { status: 404, message: "Branch not protected" };
const HIDDEN: Failure = { status: 404, message: "Not Found" };
const PLAN: Failure = {
  status: 403,
  message:
    "Upgrade to GitHub Pro or make this repository public to enable this feature.",
};
const BAD_GATEWAY: Failure = { status: 502, message: "Bad Gateway" };

const PULL_REQUEST = { type: "pull_request", parameters: {} };
const requireChecks = (...names: ReadonlyArray<string>) => ({
  type: "required_status_checks",
  parameters: {
    required_status_checks: names.map((context) => ({ context })),
  },
});

interface Setup {
  readonly branch?: string;
  readonly protection?: Answer;
  readonly rules?: Answer;
  /** Other addresses below the repository's own. */
  readonly answers?: Readonly<Record<string, Answer>>;
  readonly workflows?: Readonly<Record<string, string>>;
}

/** What `effect-config --github` reports about GitHub. */
function audit(setup: Setup): string {
  const { branch = "main", workflows = {}, answers = {} } = setup;
  const name = encodeURIComponent(branch);
  using sandbox = new Sandbox({
    "package.json": JSON.stringify({
      name: "app",
      repository: "github:example/app",
    }),
    "bin/gh": GH,
    "gh.json": JSON.stringify({
      [REPO]: { body: { default_branch: branch } },
      [`${REPO}/branches/${name}/protection`]:
        setup.protection ?? NOT_PROTECTED,
      [`${REPO}/rules/branches/${name}`]: setup.rules ?? { body: [] },
      ...Object.fromEntries(
        Object.entries(answers).map(([at, answer]) => [
          `${REPO}/${at}`,
          answer,
        ]),
      ),
    }),
    ...Object.fromEntries(
      Object.entries(workflows).map(([file, text]) => [
        `.github/workflows/${file}`,
        text,
      ]),
    ),
  });
  fs.chmodSync(path.join(sandbox.root, "bin/gh"), 0o755);
  const { output } = sandbox.cli(["--github", "."], {
    PATH: [
      path.join(sandbox.root, "bin"),
      path.dirname(process.execPath),
      sandbox.env["PATH"],
    ].join(path.delimiter),
  });
  // Without its summary, the doctor broke off.
  expect(output).toContain("Summary: 1 repo(s)");
  return output
    .split("\n")
    .filter((line) => line.includes("[github-"))
    .join("\n");
}

/** What the doctor reports when these checks are required and these workflows run. */
function auditChecks(
  required: ReadonlyArray<string>,
  workflows: Readonly<Record<string, string>>,
): string {
  const files = Object.entries(workflows).map(
    ([file, text]) => [`/app/.github/workflows/${file}`, text] as const,
  );
  const summary = Effect.runSync(
    inspectRepository("/app", { github: true }).pipe(
      Effect.provideService(
        DoctorFileSystem,
        makeMemoryFs({
          "/app/package.json": JSON.stringify({
            name: "app",
            repository: "github:example/app",
          }),
          ...Object.fromEntries(files),
        }),
      ),
      Effect.provideService(
        DoctorGitHub,
        DoctorGitHub.of({
          inspectDefaultBranchProtection: () =>
            Effect.succeed({
              defaultBranch: "main",
              hasProtectionOrRuleset: true,
              requiresPullRequest: true,
              requiredStatusChecks: required,
            }),
        }),
      ),
    ),
  );
  return summary.findings
    .filter(({ code }) => code.startsWith("github-"))
    .map(({ message }) => message)
    .join("\n");
}
const missing = (...names: ReadonlyArray<string>) =>
  `omit TypeScript/Effect CI job(s): ${names.join(", ")}.`;

/** A workflow for pull requests with one job for each entry. */
const workflow = (
  jobs: Readonly<Record<string, string>>,
  on = "[push, pull_request]",
) =>
  `on: ${on}\njobs:\n${Object.entries(jobs)
    .map(([id, fields]) => `  ${id}:\n${fields.replaceAll(/^/gmu, "    ")}\n`)
    .join("")}`;
const RUNS = "runs-on: ubuntu-latest";

describe("the rules for the default branch", () => {
  test("a ruleset for another branch protects nothing here", () => {
    const report = audit({
      answers: {
        rulesets: {
          body: [{ id: 1, target: "branch", enforcement: "active" }],
        },
        "rulesets/1": {
          body: {
            conditions: { ref_name: { include: ["refs/heads/release/*"] } },
            rules: [PULL_REQUEST, requireChecks("Test")],
          },
        },
      },
    });
    expect(report).toContain("[github-ruleset-missing]");
  });

  test("a ruleset for this branch counts, also on a later page", () => {
    const rules = [
      ...Array.from({ length: 100 }, () => ({ type: "deletion" })),
      PULL_REQUEST,
      requireChecks("Test"),
    ];
    expect(audit({ rules: { body: rules } })).toBe("");
    const report = audit({ rules: { body: rules.slice(0, 100) } });
    expect(report).toContain("[github-ruleset-no-pr-rule]");
    expect(report).toContain("[github-ruleset-no-status-checks]");
  });

  test("a default branch with a slash in its name has rules, too", () => {
    const rules = { body: [PULL_REQUEST, requireChecks("Test")] };
    expect(audit({ branch: "release/next", rules })).toBe("");
  });

  test("classic protection counts", () => {
    const protection = {
      body: {
        required_pull_request_reviews: {},
        required_status_checks: { contexts: ["Test"], checks: [] },
      },
    };
    expect(audit({ protection })).toBe("");
    expect(audit({ protection: { body: {} } })).toContain(
      "[github-ruleset-no-pr-rule]",
    );
  });

  test("the plan of a private repository stands in a note", () => {
    const report = audit({ protection: PLAN, rules: PLAN });
    expect(report).toContain("[github-ruleset-missing]");
    expect(report).toContain("HTTP 403 (plan does not enable rulesets");
  });
});

describe("an answer that says nothing about the branch", () => {
  const RATE_LIMIT: Failure = {
    status: 403,
    message: "API rate limit exceeded for user ID 1.",
  };

  test.each([
    ["rules", { rules: BAD_GATEWAY }, "Bad Gateway"],
    ["protection", { protection: BAD_GATEWAY }, "Bad Gateway"],
    ["a rate limit", { rules: RATE_LIMIT }, "rate limit"],
    ["another form", { rules: { body: { odd: true } } }, "unexpected answer"],
  ] as const)("%s", (_, setup, reason) => {
    const report = audit(setup);
    expect(report).toContain("[github-audit-failed]");
    expect(report).toContain(reason);
    expect(report).not.toContain("[github-ruleset");
  });

  const branch = (enabled: boolean, ...contexts: ReadonlyArray<string>) => ({
    "branches/main": {
      body: {
        protected: true,
        protection: { enabled, required_status_checks: { contexts } },
      },
    },
  });

  test("classic protection that only an administrator can read", () => {
    const hidden = audit({ protection: HIDDEN, answers: branch(true, "Test") });
    expect(hidden).toContain("[github-audit-failed]");
    expect(hidden).toContain("administrator");
    expect(hidden).not.toContain("[github-ruleset");
    // The rules answer what the hidden part would.
    const rules = { body: [PULL_REQUEST] };
    expect(
      audit({ protection: HIDDEN, answers: branch(true, "Test"), rules }),
    ).toBe("");
    expect(audit({ protection: HIDDEN, answers: branch(false) })).toContain(
      "[github-ruleset-missing]",
    );
  });
});

describe("the names of the checks", () => {
  test("a called workflow puts the caller's name first", () => {
    const uses =
      "uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@main";
    const workflows = { "ci.yml": workflow({ verify: uses }) };
    expect(auditChecks(["verify / Effect verify"], workflows)).toBe("");
    expect(auditChecks(["verify"], workflows)).toContain(
      missing("verify / Effect verify"),
    );
  });

  // The doctor can't read these files elsewhere, so it knows the names by heart.
  test.each([
    ["effect-verify.yml", "verify / Effect verify"],
    ["run-tests.yml", "verify / Test"],
  ])("%s has the same names here as for its callers", (file, name) => {
    const text = fs.readFileSync(
      path.join(import.meta.dirname, "../.github/workflows", file),
      "utf8",
    );
    for (const [uses, files] of [
      [`MaxFabian25/effect-config/.github/workflows/${file}@main`, {}],
      [`./.github/workflows/${file}`, { [file]: text }],
    ] as const) {
      const workflows = {
        "ci.yml": workflow({ verify: `uses: ${uses}` }),
        ...files,
      };
      expect(auditChecks([name], workflows)).toBe("");
      expect(auditChecks(["Other"], workflows)).toContain(missing(name));
    }
  });

  test("a workflow in another repository can have any names", () => {
    const uses = "uses: example/shared/.github/workflows/checks.yml@v1";
    const workflows = { "ci.yml": workflow({ verify: uses }) };
    expect(auditChecks(["verify / Types"], workflows)).toBe("");
    const report = auditChecks(["verify"], workflows);
    expect(report).toContain(missing("verify / ?"));
    expect(report).toContain("`?`");
  });

  test("inputs and nested calls", () => {
    const workflows = {
      "ci.yml": workflow({
        verify: 'name: "Verify"\nuses: ./.github/workflows/outer.yml',
      }),
      "outer.yml": workflow(
        {
          inner: "uses: ./.github/workflows/inner.yml\nwith:\n  tool: tsc",
        },
        "workflow_call",
      ),
      "inner.yml": workflow(
        { check: `name: "Run \${{ inputs.tool }}"\n${RUNS}` },
        "{ workflow_call: { inputs: { tool: { type: string } } } }",
      ),
      // One that calls itself ends.
      "loop.yml": workflow(
        { again: "uses: ./.github/workflows/loop.yml" },
        "[pull_request, workflow_call]",
      ),
    };
    expect(auditChecks(["Verify / inner / Run tsc"], workflows)).toBe("");
    expect(auditChecks(["Verify"], workflows)).toContain(
      missing("Verify / inner / Run tsc"),
    );
  });

  test("a comment, an apostrophe and other forms of YAML", () => {
    const workflows = {
      "ci.yml": [
        "on: { pull_request: }",
        "jobs: # all of them",
        "    lint: # first",
        "        name: Lint the app # quick",
        `        ${RUNS}`,
        "    types:",
        '        name: "Check the app\'s types"',
        `        ${RUNS}`,
        "    effect: { name: 'Effect #1', runs-on: ubuntu-latest }",
        "",
      ].join("\n"),
    };
    const names = ["Lint the app", "Check the app's types", "Effect #1"];
    expect(auditChecks(names, workflows)).toBe("");
    expect(auditChecks(["Other"], workflows)).toContain(missing(...names));
  });

  test("a matrix makes one check for each of its jobs", () => {
    const matrix = "strategy: { matrix: { os: [linux, mac], bun: [1, 2] } }";
    const workflows = {
      "ci.yml": workflow({
        lint: `name: "Lint on \${{ matrix.os }}"\n${matrix}\n${RUNS}`,
        // Without an expression in the name, GitHub adds the values.
        check: `name: Check\n${matrix}\n${RUNS}`,
        verify: `${RUNS}\nstrategy: { matrix: { include: [{ os: linux }] } }`,
      }),
    };
    const required = [
      "Lint on linux",
      "Check (linux, 1)",
      "Check (linux, 2)",
      "Check (mac, 1)",
      "verify (linux)",
    ];
    expect(auditChecks(required, workflows)).toContain(
      missing("Lint on mac", "Check (mac, 2)"),
    );
    expect(
      auditChecks([...required, "Lint on mac", "Check (mac, 2)"], workflows),
    ).toBe("");
  });

  test("a part that only a run knows can be anything", () => {
    const workflows = {
      "ci.yml": workflow({
        a: `name: "Lint \${{ vars.TOOL }} (all)"\n${RUNS}`,
      }),
    };
    expect(auditChecks(["Lint oxlint (all)"], workflows)).toBe("");
    expect(auditChecks(["Lint oxlint all"], workflows)).toContain(
      missing("Lint ? (all)"),
    );
  });

  test("the known parts of a name keep their order and don't overlap", () => {
    const name = 'name: "lint ${{ vars.A }} on ${{ vars.B }} on"';
    const workflows = { "ci.yml": workflow({ a: `${name}\n${RUNS}` }) };
    expect(auditChecks(["Lint a on b on"], workflows)).toBe("");
    for (const check of ["Lint a on", "a lint b on c on", "Lint a on b on c"]) {
      expect(auditChecks([check], workflows)).toContain(
        missing("lint ? on ? on"),
      );
    }
  });

  test("what never runs for a pull request needs no check", () => {
    const workflows = {
      "push.yml": workflow(
        { lint: `if: github.event_name != 'pull_request'\n${RUNS}` },
        "push",
      ),
      "both.yml": workflow({
        "check-main": `if: github.ref == 'refs/heads/main'\n${RUNS}`,
        "check-push": `if: \${{ github.event_name == 'push' }}\n${RUNS}`,
        "check-never": `if: false\n${RUNS}`,
        "check-fork": `if: github.event.pull_request.head.repo.fork\n${RUNS}`,
      }),
      "needs.yml": workflow({
        "check-after": `needs: [build]\n${RUNS}`,
        "check-report": `needs: build\nif: always() && needs.build.result != 'skipped'\n${RUNS}`,
        "check-anyway": `needs: build\nif: always()\n${RUNS}`,
        build: `if: github.event_name == 'push'\n${RUNS}`,
      }),
      "queue.yml": workflow({ typescript: RUNS }, "merge_group"),
    };
    expect(auditChecks(["Other"], workflows)).toContain(
      missing("check-fork", "check-anyway", "typescript"),
    );
  });
});
