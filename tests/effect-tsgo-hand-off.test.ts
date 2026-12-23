import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Sandbox } from "./sandbox.ts";

const LAUNCHER = path.resolve(import.meta.dirname, "../src/effect-tsgo.ts");

// Stands in for the command that takes the run elsewhere: it writes down what it
// got and ends the way its first argument says.
const RECEIVER = `
  import * as fs from "node:fs";
  const [ending, ...argv] = process.argv.slice(2);
  const { EFFECT_CONFIG_HAND_OFF: handOff, HOME: home } = process.env;
  const record = { argv, cwd: process.cwd(), handOff, home };
  fs.writeFileSync(import.meta.dirname + "/record.json", JSON.stringify(record));
  console.log("output of the receiver");
  if (ending === "killed") process.kill(process.pid, "SIGTERM");
  else process.exitCode = Number(ending);
`;

const PROJECT = {
  ".gitignore": "/ignored/\n*.local.json\nnode_modules\n",
  "tsconfig.json": JSON.stringify({
    compilerOptions: { noEmit: true, strict: true, types: [] },
    include: ["src"],
  }),
  ".oxlintrc.json": "{}",
  "src/a.ts": 'export const planted: number = "text";\n',
};

let project: Sandbox;
let computer: Sandbox;

beforeEach(() => {
  project = new Sandbox(PROJECT);
  project.commit();
  computer = new Sandbox({ "receiver.ts": RECEIVER });
  useReceiver("7");
});

afterEach(() => {
  project[Symbol.dispose]();
  computer[Symbol.dispose]();
});

function writeSetting(text: string): void {
  computer.write({ "effect-config/hand-off.json": text });
}

function useReceiver(ending: string): void {
  const receiver = path.join(computer.root, "receiver.ts");
  const command = [process.execPath, "--no-env-file", receiver, ending];
  writeSetting(JSON.stringify({ command }));
}

function launch(
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) {
  const ran = spawnSync(
    process.execPath,
    ["--no-env-file", LAUNCHER, ...args],
    {
      cwd: options.cwd ?? project.root,
      encoding: "utf8",
      env: { ...project.env, XDG_CONFIG_HOME: computer.root, ...options.env },
    },
  );
  const record: unknown = JSON.parse(computer.read("record.json") || "null");
  return {
    status: ran.status,
    signal: ran.signal,
    stderr: ran.stderr,
    output: `${ran.stdout}${ran.stderr}`,
    record,
  };
}

const TYPE_ERROR = "TS2322";

const named = (args: ReadonlyArray<string>) => ({ name: args.join(" "), args });

describe("a whole-project run goes to the command in the setting", () => {
  test.each(
    [
      ["tsc", "--noEmit"],
      ["tsc@7.0.2", "--noEmit"],
      ["tsc", "--noEmit", "-p", "src/../tsconfig.json"],
      ["tsc", "--project", "tsconfig.json", "--noEmit"],
      ["tsc", "-p", ".", "--noEmit"],
      ["oxlint", "--type-aware"],
      ["oxlint", "--type-check"],
      ["oxlint", "--type-aware", "src"],
      ["oxlint", "--type-aware", "src", "src/a.ts"],
    ].map(named),
  )("$name", ({ args }) => {
    const ran = launch(args);
    expect(ran.record).toEqual({
      argv: ["effect-tsgo", ...args],
      cwd: project.root,
      handOff: "off",
      home: project.env["HOME"],
    });
    expect(ran.status).toBe(7);
    expect(ran.output).toBe("output of the receiver\n");
  });

  test("from a folder below the top, and with a file that Git doesn't track yet", () => {
    project.write({ "app/new.json": "{}" });
    const cwd = path.join(project.root, "app");
    const args = ["tsc", "--noEmit", "-p", "../tsconfig.json"];
    expect(launch(args, { cwd }).record).toMatchObject({ cwd });
  });

  test("and a signal that ends the command ends this one", () => {
    useReceiver("killed");
    expect(launch(["tsc", "--noEmit"]).signal).toBe("SIGTERM");
  });
});

describe("other runs stay here", () => {
  test.each(
    [
      ["tsc", "--noEmit", "--noEmit", "false"],
      ["tsc", "--noEmit", "--incremental"],
      ["tsc", "--noEmit", "-b", "--clean"],
      ["tsc", "--noEmit", "--generateTrace", "trace"],
      ["tsc", "--noEmit", "--pprofDir", "profiles"],
      ["tsc", "--outDir", "--noEmit"],
      ["tsc", "--noEmit", "-p"],
      ["tsc", "--noEmit", "-p", "missing.json"],
      ["tsc", "--noEmit", "src/a.ts"],
      ["oxlint", "--type-aware", "missing"],
      ["oxlint", "--type-aware", "--print-config"],
      ["oxlint", "--type-aware", "-c", ".oxlintrc.json"],
      ["oxlint", "--type-aware", "--", "src"],
      // The unknown option ends the run, which would otherwise keep watching.
      ["tsc", "--noEmit", "--watch", "--unknown"],
      ["tsc", "--noEmit", "-w", "--unknown"],
      ["tsc", "--noEmit", "-Watch", "--unknown"],
      ["tsc", "--noEmit", "--version"],
      ["tsc", "--noEmit", "-v"],
      ["tsc", "--noEmit", "--help"],
      ["tsc", "--noEmit", "-h"],
      ["tsc", "--noEmit", "-?"],
      ["tsc", "--noEmit", "--all"],
      ["tsc", "--noEmit", "--init"],
      ["tsc", "--noEmit", "--showConfig"],
      ["tsc", "--noEmit", "--lsp", "--stdio"],
      ["tsc", "--noEmit", "--api"],
      ["tsc"],
      ["tsc", "-p", "tsconfig.json"],
      ["tsc", "--noEmit", "false"],
      ["oxlint"],
      ["oxlint", "src"],
      ["oxlint", "--type-aware", "--help"],
      ["oxlint", "--type-aware", "-h"],
      ["oxlint", "--type-aware", "--version"],
      ["oxlint", "--type-aware", "-V"],
      ["oxlint", "--type-aware", "--lsp"],
      ["oxlint", "--type-aware", "--init"],
      ["oxlint", "--type-aware", "--fix"],
      ["oxlint", "--type-aware", "--fix-suggestions"],
      ["oxlint", "--type-aware", "--fix-dangerously"],
      ["oxlint", "--type-aware", "--no-ignore"],
      ["oxlint", "--type-aware", "--no-ignore=vcs"],
      ["--version"],
      ["get-exe-path"],
    ].map(named),
  )("$name", ({ args }) => {
    const handedOff = launch(args);
    const env = { EFFECT_CONFIG_HAND_OFF: "off" };
    const { status, stderr } = launch(args, { env });
    expect(handedOff).toMatchObject({ record: null, status, stderr });
  });

  test("`effect-config tsgo`, whose project has another `effect-tsgo`", () => {
    const env = { XDG_CONFIG_HOME: computer.root };
    const ran = project.cli(["tsgo", "tsc", "--noEmit"], env);
    expect(ran.output).toContain(TYPE_ERROR);
    expect(computer.read("record.json")).toBe("");
  });

  test.each(
    [
      ["src/a.ts"],
      ["-c", ".oxlintrc.json", "src/a.ts"],
      ["--", "src/a.ts"],
    ].map(named),
  )("oxlint that names only files: $name", ({ args }) => {
    const ran = launch(["oxlint", "--type-aware", "--type-check", ...args]);
    expect(ran.record).toBeNull();
    expect(ran.output).toContain(TYPE_ERROR);
  });
});

describe("a project that a copy would miss is checked here", () => {
  function expectCheckedHere(ran: ReturnType<typeof launch>): void {
    expect(ran.record).toBeNull();
    expect(ran.output).toContain(TYPE_ERROR);
    expect(ran.status).not.toBe(0);
  }

  test("outside a worktree, also when a Git hook names another repository", () => {
    using copy = new Sandbox(PROJECT);
    const cwd = copy.root;
    expectCheckedHere(launch(["tsc", "--noEmit"], { cwd }));
    const env = { GIT_DIR: path.join(project.root, ".git") };
    expectCheckedHere(launch(["tsc", "--noEmit"], { cwd, env }));
  });

  test("in a folder that Git ignores", () => {
    const { "tsconfig.json": config, "src/a.ts": source } = PROJECT;
    project.write({
      "ignored/copy/tsconfig.json": config,
      "ignored/copy/src/a.ts": source,
    });
    const cwd = path.join(project.root, "ignored", "copy");
    expectCheckedHere(launch(["tsc", "--noEmit"], { cwd }));
    const listed = ["tsc", "--noEmit", "-p", "../../tsconfig.json"];
    expectCheckedHere(launch(listed, { cwd }));
  });

  test.each(
    [
      ["tsc", "--noEmit", "-p", "ignored"],
      ["tsc", "--noEmit", "-p", "own.local.json"],
      ["tsc", "--noEmit", "@ignored/arguments"],
      ["oxlint", "--type-aware", "--type-check", "-c", "ignored/lint.json"],
      ["oxlint", "--type-aware", "--type-check", "-cignored/lint.json"],
      ["oxlint", "--type-aware", "--type-check", "--config=ignored/lint.json"],
    ].map(named),
  )("with an argument that Git ignores: $name", ({ args }) => {
    const include = { include: ["../src"] };
    project.write({
      "ignored/tsconfig.json": JSON.stringify(include),
      "ignored/arguments": "--noEmit",
      "ignored/lint.json": "{}",
      "own.local.json": PROJECT["tsconfig.json"],
    });
    expectCheckedHere(launch(args));
  });

  test.each(["tsconfig.json", ".oxlintrc.json"])(
    "with a %s that Git ignores",
    (config) => {
      using local = new Sandbox({ ...PROJECT, ".gitignore": `${config}\n` });
      local.commit();
      const args = ["oxlint", "--type-aware", "--type-check"];
      expectCheckedHere(launch(args, { cwd: local.root }));
    },
  );

  test("through a link that Git ignores", () => {
    fs.mkdirSync(path.join(project.root, "ignored"));
    const link = path.join(project.root, "ignored", "linked.json");
    fs.symlinkSync("../tsconfig.json", link);
    const ran = launch(["tsc", "--noEmit", "-p", "ignored/linked.json"]);
    expect(ran.record).toBeNull();
  });

  test("with a submodule, which Git lists without its files", () => {
    project.write({ ".gitmodules": "" });
    expectCheckedHere(launch(["tsc", "--noEmit"]));
  });

  test("with an argument outside the worktree, also through a link", () => {
    using copy = new Sandbox(PROJECT);
    const config = path.relative(
      project.root,
      path.join(copy.root, "tsconfig.json"),
    );
    expectCheckedHere(launch(["tsc", "--noEmit", "-p", config]));
    fs.symlinkSync(copy.root, path.join(project.root, "linked"));
    expectCheckedHere(launch(["tsc", "--noEmit", "-p", "linked"]));
    fs.symlinkSync(config, path.join(project.root, "linked.json"));
    const ran = launch(["tsc", "--noEmit", "-p", "linked.json"]);
    expect(ran.record).toBeNull();
  });

  test("with an absolute path, which another computer may not have", () => {
    const config = path.join(project.root, "tsconfig.json");
    expectCheckedHere(launch(["tsc", "--noEmit", "-p", config]));
    const missing = "/not-on-this-computer/tsconfig.json";
    expect(launch(["tsc", "--noEmit", "-p", missing]).record).toBeNull();
  });

  test("with packages linked from another folder, also from a folder below", () => {
    using other = new Sandbox({ "node_modules/some/index.d.ts": "" });
    fs.symlinkSync(
      path.join(other.root, "node_modules"),
      path.join(project.root, "node_modules"),
    );
    expectCheckedHere(launch(["tsc", "--noEmit"]));
    const cwd = path.join(project.root, "src");
    expectCheckedHere(launch(["tsc", "--noEmit", "-p", ".."], { cwd }));
  });

  test("with packages linked in the folder that an argument names", () => {
    project.write({
      "app/tsconfig.json": JSON.stringify({ include: ["../src"] }),
    });
    fs.symlinkSync("../src", path.join(project.root, "app", "node_modules"));
    expectCheckedHere(launch(["tsc", "--noEmit", "-p", "app"]));
  });
});

describe("the setting", () => {
  test("changes nothing while it is absent", () => {
    fs.rmSync(path.join(computer.root, "effect-config"), { recursive: true });
    const ran = launch(["tsc", "--noEmit"]);
    expect(ran.output).toContain(TYPE_ERROR);
    expect(ran.stderr).toBe("");
  });

  test("is read from .config in the home folder without XDG_CONFIG_HOME", () => {
    const setting = computer.read("effect-config/hand-off.json");
    computer.write({ ".config/effect-config/hand-off.json": setting });
    const env = { XDG_CONFIG_HOME: "", HOME: computer.root };
    expect(launch(["tsc", "--noEmit"], { env }).record).not.toBeNull();
  });

  test.each([
    ["a relative XDG_CONFIG_HOME", { XDG_CONFIG_HOME: "settings" }],
    [
      "a home folder without folders",
      { XDG_CONFIG_HOME: "", HOME: "/dev/null" },
    ],
  ])("is absent with %s", (_, env) => {
    project.write({
      "settings/effect-config/hand-off.json": "{",
    });
    const ran = launch(["tsc", "--noEmit"], { env });
    expect(ran.output).toContain(TYPE_ERROR);
    expect(ran.stderr).toBe("");
  });

  test("is ignored for a run with EFFECT_CONFIG_HAND_OFF=off", () => {
    const env = { EFFECT_CONFIG_HAND_OFF: "off" };
    const ran = launch(["tsc", "--noEmit"], { env });
    expect(ran.record).toBeNull();
    expect(ran.output).toContain(TYPE_ERROR);
  });

  test.each([
    "{",
    "[]",
    "null",
    "{}",
    '{"command": "agent"}',
    '{"command": []}',
    '{"command": [""]}',
    '{"command": ["agent", ""]}',
    '{"command": ["agent", 1]}',
  ])("stops the run while it holds %s", (text) => {
    writeSetting(text);
    const ran = launch(["tsc", "--noEmit"]);
    expect(ran.status).toBe(1);
    expect(ran.output).toContain(
      path.join(computer.root, "effect-config", "hand-off.json"),
    );
    expect(ran.output).not.toContain(TYPE_ERROR);
  });

  test("runs the check here when its command isn't installed", () => {
    writeSetting('{"command": ["not-an-installed-command", "--"]}');
    const ran = launch(["tsc", "--noEmit"]);
    expect(ran.output).toContain(TYPE_ERROR);
    expect(ran.stderr).toMatch(/^.*"not-an-installed-command".*\n$/u);
  });
});
