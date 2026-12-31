import { describe, expect, test, vi } from "vite-plus/test";
import { Sandbox } from "./sandbox.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Each call names a flag that its command would leave out of the check. */
const UNUSED: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["--github", ["docs", "--github"]],
  ["--docs", ["docs", "--docs"]],
  ["--github", ["boundaries", "--github"]],
  ["--docs", ["boundaries", "--docs"]],
  ["--max-agents-bytes", ["boundaries", "--max-agents-bytes", "20"]],
  ["--allow-public-guides", ["boundaries", "--allow-public-guides"]],
  ["--max-agents-bytes", ["--max-agents-bytes", "20"]],
  ["--allow-public-guides", ["--allow-public-guides"]],
];

/** Every flag that each command does use. */
const USED: ReadonlyArray<ReadonlyArray<string>> = [
  ["--json", "--github"],
  ["--json", "--docs", "--max-agents-bytes", "9000", "--allow-public-guides"],
  ["--json", "--max-agents-bytes", "9000", "--allow-public-guides", "--docs"],
  ["docs", "--json", "--max-agents-bytes", "9000", "--allow-public-guides"],
  ["boundaries", "--json"],
];

describe("effect-config flags", () => {
  test.each(UNUSED)("refuses %s in %j", (flag, args) => {
    using repo = new Sandbox({ "package.json": '{ "name": "fixture" }' });
    const { exitCode, output } = repo.cli([...args, "."]);
    expect(exitCode).toBe(2);
    const [error = ""] = output.split("\n");
    expect(error).toMatch(/^Error: /u);
    expect(error).toContain(`use ${flag}`);
    expect(output).toContain("Usage:");
  });

  test.each(USED.map((args) => [args] as const))("runs with %j", (args) => {
    using repo = new Sandbox({ "package.json": '{ "name": "fixture" }' });
    const { exitCode, output } = repo.cli([...args, "."]);
    expect(exitCode).not.toBe(2);
    expect(output).toMatch(/^\{/u);
  });

  test("names the flags of each command in the usage text", () => {
    using repo = new Sandbox({});
    const lines = repo.cli(["--help"]).output.split("\n");
    const flagsOf = (start: string) =>
      lines
        .find((line) => line.startsWith(`  ${start}`))
        ?.match(/--[a-z-]+/gu)
        ?.toSorted();
    const docs = ["--allow-public-guides", "--json", "--max-agents-bytes"];
    expect(flagsOf("effect-config [")).toEqual(
      [...docs, "--docs", "--github", "--strict"].toSorted(),
    );
    expect(flagsOf("effect-config docs")).toEqual([...docs, "--strict"]);
    expect(flagsOf("effect-config boundaries")).toEqual(["--json", "--strict"]);
  });
});
