import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vite-plus/test";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import * as http from "node:http";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { Effect, Result, Schema } from "effect";
import type { Level } from "../src/audit.ts";
import { runAudit } from "../src/audit.ts";
import { BIN, Sandbox } from "./sandbox.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** The registry's answer: a notice about each named version, or an answer that is no list. */
let published: Record<string, { id: string; severity: string }> = {};
let broken: { status: number; body: string } | undefined;
let asked = 0;

const decodeAsked = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  ),
  { onExcessProperty: "error" },
);

/** Like npm's registry, it names only the notices that one of the given versions has. */
const registry = http.createServer((request, response) => {
  const parts: Array<Buffer> = [];
  request.on("data", (part: Buffer) => parts.push(part));
  request.on("end", () => {
    asked += 1;
    if (broken !== undefined) {
      response.writeHead(broken.status).end(broken.body);
      return;
    }
    const body = Buffer.concat(parts);
    const text = (body[0] === 0x1f ? gunzipSync(body) : body).toString("utf8");
    const packages = Object.entries(decodeAsked(text));
    const answer = Object.fromEntries(
      packages
        .map(([name, versions]): [string, ReadonlyArray<object>] => [
          name,
          versions.flatMap((version) => {
            const notice = published[`${name}@${version}`];
            return notice === undefined
              ? []
              : {
                  id: 1,
                  url: `https://example.com/${notice.id}`,
                  title: `${name} is at fault`,
                  severity: notice.severity,
                  vulnerable_versions: version,
                };
          }),
        ])
        .filter(([, notices]) => notices.length !== 0),
    );
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(answer));
  });
});
beforeAll(() =>
  Effect.runPromise(
    Effect.callback<void>((resume) => {
      registry.listen(0, "127.0.0.1", () => {
        resume(Effect.void);
      });
    }),
  ),
);
afterAll(() => {
  registry.close();
});

const address = () => {
  const at = registry.address();
  if (at === null || typeof at === "string") throw new Error("no port");
  return `http://127.0.0.1:${at.port}/`;
};

/** A lock file with these packages at these versions. */
const lock = (packages: Readonly<Record<string, string>>) =>
  JSON.stringify({
    lockfileVersion: 1,
    workspaces: { "": { name: "x", dependencies: packages } },
    packages: Object.fromEntries(
      Object.entries(packages).map(([name, version]) => [
        name,
        [`${name}@${version}`, "", {}, "sha512-AAAA"],
      ]),
    ),
  });
const project = (packages: Readonly<Record<string, string>>) => ({
  "package.json": "{}",
  "bun.lock": lock(packages),
  // Bun reads the registry from here, also for the lock file of the base.
  ".npmrc": `registry=${address()}\n`,
});

const audit = async (
  box: Sandbox,
  env: Readonly<Record<string, string>> = {},
  level: Level = "high",
  folder = ".",
) => {
  const lines: Array<string> = [];
  const spies = (["log", "error"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((text) => {
      lines.push(String(text));
    }),
  );
  const ran = await Effect.runPromise(
    Effect.result(
      runAudit(
        { cwd: path.join(box.root, folder), env: { ...box.env, ...env } },
        { level, retryAfter: 1 },
      ),
    ),
  );
  for (const spy of spies) spy.mockRestore();
  return {
    code: Result.isSuccess(ran) ? ran.success : ran.failure.message,
    output: lines.join("\n"),
  };
};

/** Runs the command itself. The registry is in this process, so nothing here may block it. */
const command = (
  box: Sandbox,
  env: Readonly<Record<string, string>>,
  ...args: ReadonlyArray<string>
) =>
  Effect.runPromise(
    Effect.callback<{ code: number | null; output: string }>((resume) => {
      const child = spawn(process.execPath, [BIN, "audit", ...args], {
        cwd: box.root,
        env: { ...box.env, ...env },
      });
      let output = "";
      child.stdout.on("data", (text) => (output += String(text)));
      child.stderr.on("data", (text) => (output += String(text)));
      child.on("close", (code) => {
        resume(Effect.succeed({ code, output }));
      });
    }),
  );

/** A push event whose commit before the push is this one. */
const push = (box: Sandbox, before: string) => {
  const event = path.join(box.root, ".git", "push.json");
  fs.writeFileSync(event, JSON.stringify({ before }));
  return { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: event };
};

const start = (packages: Readonly<Record<string, string>>) => {
  broken = undefined;
  published = {
    "old@1.0.0": { id: "OLD", severity: "high" },
    "bad@1.0.0": { id: "BAD", severity: "high" },
    "mild@1.0.0": { id: "MILD", severity: "moderate" },
  };
  const box = new Sandbox(project(packages));
  box.commit();
  asked = 0;
  return box;
};

describe("a pull request", () => {
  test("that adds a package with a notice fails and names it", async () => {
    using box = start({ fine: "1.0.0" });
    const env = box.pullRequest(project({ fine: "1.0.0", bad: "1.0.0" }));
    const { code, output } = await audit(box, env);
    expect(code).toBe(1);
    expect(output).toContain("bad: bad is at fault (high)");
  });

  test("that touches no package passes and prints the notice of the base", async () => {
    using box = start({ old: "1.0.0" });
    const { code, output } = await audit(box, box.pullRequest({ a: "x" }));
    expect(code).toBe(0);
    expect(output).toContain("https://example.com/OLD");
  });

  test("that moves another package passes beside a notice of the base", async () => {
    using box = start({ old: "1.0.0", fine: "1.0.0" });
    const env = box.pullRequest(project({ old: "1.0.0", fine: "2.0.0" }));
    const { code, output } = await audit(box, env);
    expect(code).toBe(0);
    expect(output).toContain("https://example.com/OLD");
  });

  test("fails for its own notice alone when the base has another one", async () => {
    using box = start({ old: "1.0.0" });
    const env = box.pullRequest(project({ old: "1.0.0", bad: "1.0.0" }));
    const { code, output } = await audit(box, env);
    expect(code).toBe(1);
    const [shared, added] = output.split("This change brings in");
    expect(shared).toContain("https://example.com/OLD");
    expect(added).toContain("https://example.com/BAD");
    expect(added).not.toContain("OLD");
  });

  test("that moves a package from one notice to another fails for the new one", async () => {
    using box = start({ old: "1.0.0" });
    published["old@2.0.0"] = { id: "OTHER", severity: "high" };
    const env = box.pullRequest(project({ old: "2.0.0" }));
    const { code, output } = await audit(box, env);
    expect(code).toBe(1);
    expect(output).toContain("https://example.com/OTHER");
  });

  test("that takes a package from a good to a bad version fails", async () => {
    using box = start({ bad: "0.9.0" });
    const env = box.pullRequest(project({ bad: "1.0.0" }));
    expect((await audit(box, env)).code).toBe(1);
  });

  test("fails for a milder notice only at that level", async () => {
    using box = start({});
    const env = box.pullRequest(project({ mild: "1.0.0" }));
    expect((await audit(box, env)).code).toBe(0);
    expect((await audit(box, env, "moderate")).code).toBe(1);
  });

  test("that brings the first lock file fails for its notice", async () => {
    using box = start({});
    box.git("rm", "-q", "bun.lock");
    box.commit();
    const env = box.pullRequest(project({ bad: "1.0.0" }));
    expect((await audit(box, env)).code).toBe(1);
  });

  test("in a folder below compares the lock file there", async () => {
    using box = start({ bad: "1.0.0" });
    const files = Object.entries(project({ bad: "1.0.0" }));
    const env = box.pullRequest(
      Object.fromEntries(files.map(([name, text]) => [`app/${name}`, text])),
    );
    expect((await audit(box, env, "high", "app")).code).toBe(1);
  });

  test("in a folder below passes beside a notice that this folder had before", async () => {
    using box = start({ a: "1.0.0" });
    const below = (packages: Readonly<Record<string, string>>) =>
      Object.fromEntries(
        Object.entries(project(packages)).map(([name, text]) => [
          `app/${name}`,
          text,
        ]),
      );
    box.write(below({ old: "1.0.0" }));
    box.commit();
    const env = box.pullRequest(below({ old: "1.0.0", a: "1.0.0" }));
    expect((await audit(box, env, "high", "app")).code).toBe(0);
  });

  test("tested together with another one fails for the notice of either", async () => {
    using box = start({ old: "1.0.0" });
    const env = box.pullRequest(project({ old: "1.0.0", bad: "1.0.0" }));
    const head = box.git("rev-parse", "HEAD^2");
    box.git("switch", "-q", "-c", "partner", "HEAD^1");
    box.write({ b: "x" });
    const partner = box.commit();
    box.git("switch", "-q", "--detach", head);
    box.git("merge", "-q", "--no-ff", "--no-edit", partner);
    const both = box.git("rev-parse", "HEAD");
    box.git("switch", "-q", "--detach", "main^1");
    box.git("merge", "-q", "--no-ff", "--no-edit", both);
    const ran = await audit(box, {
      ...env,
      EFFECT_TESTS_PAIR: `${head} ${partner}`,
    });
    expect(ran.code).toBe(1);
    expect(ran.output).toContain("https://example.com/OLD");
  });

  test("without its base says what is missing", async () => {
    using box = start({ old: "1.0.0" });
    const env = { ...box.pullRequest({ a: "x" }) };
    box.git("checkout", "-q", "topic");
    expect((await audit(box, env)).code).toContain("fetch-depth: 2");
  });
});

describe("a list that can't be read", () => {
  const answers = [
    { status: 500, body: "no" },
    { status: 200, body: "<html>" },
    { status: 200, body: '{"error":"later"}' },
  ];

  test.each(answers)("stops a change of the packages: %j", async (answer) => {
    using box = start({ fine: "1.0.0" });
    const env = box.pullRequest(project({ fine: "2.0.0" }));
    broken = answer;
    const { code } = await audit(box, env);
    expect(code).toContain("the list of notices can't be read");
    // More than once for each of the two lock files.
    expect(asked).toBeGreaterThan(2);
  });

  test.each(answers)("stops no other change: %j", async (answer) => {
    using box = start({ old: "1.0.0" });
    const env = box.pullRequest({ a: "x" });
    broken = answer;
    const { code, output } = await audit(box, env);
    expect(code).toBe(0);
    expect(output).toContain("The list can't be read now");
  });
});

describe("a run that isn't a pull request's", () => {
  test("fails after a push that brings a notice, and passes after the next push", async () => {
    using box = start({ fine: "1.0.0" });
    const first = box.git("rev-parse", "HEAD");
    box.write(project({ bad: "1.0.0" }));
    const second = box.commit();
    // Two commits in one push, so the parent alone wouldn't show it.
    box.write({ a: "x" });
    const third = box.commit();
    expect((await audit(box, push(box, first))).code).toBe(1);
    expect((await audit(box, push(box, second))).code).toBe(0);
    // A shallow checkout lacks the commit, so its parent counts.
    expect((await audit(box, push(box, "1".repeat(40)))).code).toBe(0);
    box.git("reset", "-q", "--hard", second);
    expect((await audit(box, push(box, "1".repeat(40)))).code).toBe(1);
    expect(third).not.toBe(second);
  });

  test("passes when nothing says what the change is", async () => {
    using box = start({ old: "1.0.0" });
    const { code, output } = await audit(box, {
      GITHUB_EVENT_NAME: "schedule",
    });
    expect(code).toBe(0);
    expect(output).toContain("https://example.com/OLD");
  });

  test("compares a branch on a computer with the main branch", async () => {
    using box = start({ old: "1.0.0" });
    box.git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await audit(box)).code).toBe(0);
    box.write(project({ old: "1.0.0", bad: "1.0.0" }));
    expect((await audit(box)).code).toBe(1);
  });
});

test("the command takes the level from its option, and high without one", async () => {
  using box = start({ a: "1.0.0" });
  const env = box.pullRequest(project({ a: "1.0.0", mild: "1.0.0" }));
  const [usual, high, moderate, wrong] = await Promise.all([
    command(box, env),
    command(box, env, "--audit-level=high"),
    command(box, env, "--audit-level=moderate"),
    command(box, env, "--audit-level=none"),
  ]);
  expect(usual.code).toBe(0);
  expect(high.code).toBe(0);
  expect(moderate.code).toBe(1);
  expect(moderate.output).toContain("https://example.com/MILD");
  expect(wrong.code).toBe(2);
  expect(wrong.output).toContain("--audit-level can't be none");
});

test("a folder without package.json is an error, because Bun would call it clean", async () => {
  using box = start({ bad: "1.0.0" });
  fs.rmSync(path.join(box.root, "package.json"));
  expect((await audit(box)).code).toContain("no package.json");
});
