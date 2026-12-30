import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import basePreset from "../oxlint/base.json" with { type: "json" };
import strictPreset from "../oxlint/strict-boundaries.json" with { type: "json" };
import { RULE_EXAMPLES } from "./rule-examples.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const EFFECT_TSGO = path.join(ROOT, "node_modules", ".bin", "effect-tsgo");
const TIMEOUT = 60_000;

/** Every rule that a preset turns on by name. */
const PRESET_RULES = [
  basePreset.rules,
  ...basePreset.overrides.map(({ rules }) => rules),
  strictPreset.rules,
].flatMap((rules) =>
  Object.entries(rules)
    .filter(([, level]) => level !== "off")
    .map(([rule]) => rule),
);

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the report holds more than the rule and the file
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.Array(
        Schema.Struct({
          code: Schema.optional(Schema.String),
          filename: Schema.String,
          severity: Schema.String,
        }),
      ),
    }),
  ),
  { onExcessProperty: "ignore" },
);

/** Runs `effect-tsgo` in a project that extends both presets and holds these files. */
function run(files: Readonly<Record<string, string>>, args: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ec-preset-rules-"));
  try {
    fs.symlinkSync(
      path.join(ROOT, "node_modules"),
      path.join(dir, "node_modules"),
    );
    fs.symlinkSync(ROOT, path.join(dir, "effect-config"));
    const all = {
      "package.json": '{ "name": "consumer", "type": "module" }',
      "tsconfig.json": JSON.stringify({
        extends: "./effect-config/tsconfig/base.json",
        compilerOptions: { types: ["bun"] },
        include: ["src"],
      }),
      ".oxlintrc.json": JSON.stringify({
        extends: ["./effect-config/oxlint/strict-boundaries.json"],
      }),
      ...files,
    };
    for (const [name, content] of Object.entries(all)) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    return spawnSync(EFFECT_TSGO, args, { cwd: dir, encoding: "utf8" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("what the presets report", () => {
  test("every rule that a preset turns on has an example", () => {
    expect(
      PRESET_RULES.filter((rule) => !(rule in RULE_EXAMPLES)),
      "rules without an example in tests/rule-examples.ts",
    ).toEqual([]);
  });

  test(
    "every rule reports an error in its own example",
    () => {
      const examples = Object.entries(RULE_EXAMPLES).map(
        ([rule, { code, folder = "src" }]) => ({
          rule,
          code,
          file: `${folder}/${rule.replaceAll("/", "-")}${folder === "tests" ? ".test" : ""}.ts`,
        }),
      );
      const { stdout } = run(
        Object.fromEntries(examples.map(({ file, code }) => [file, code])),
        [
          "oxlint",
          "--type-aware",
          "--format=json",
          ...examples.map(({ file }) => file),
        ],
      );
      const reported = new Set(
        decodeReport(stdout)
          .diagnostics.filter(({ severity }) => severity === "error")
          .map(({ code, filename }) => `${filename} ${code}`),
      );
      const silent = examples.filter(({ rule, file }) => {
        const [plugin, name] = rule.includes("/")
          ? rule.split("/")
          : ["eslint", rule];
        return !reported.has(`${file} ${plugin}(${name})`);
      });
      expect(silent, "rules that report nothing in their example").toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "the TypeScript preset rejects an unchecked index and unused private members",
    () => {
      const { stdout } = run(
        {
          "src/clean.ts":
            "export const first = (xs: ReadonlyArray<string>): string | undefined => xs[0];\n",
          "src/index-access.ts":
            "export const first = (xs: ReadonlyArray<string>): string => xs[0];\n",
          "src/private-field.ts":
            "export class A {\n  private readonly unused = true;\n}\n",
          "src/hash-field.ts": "export class A {\n  #unused = 1;\n}\n",
        },
        ["tsc", "--noEmit", "--pretty", "false"],
      );
      expect(
        [...stdout.matchAll(/^(\S+)\(.*?error (TS\d+)/gmu)].map(
          ([, file, code]) => `${file} ${code}`,
        ),
      ).toEqual([
        "src/hash-field.ts TS6133",
        "src/index-access.ts TS2322",
        "src/private-field.ts TS6133",
      ]);
    },
    TIMEOUT,
  );
});
