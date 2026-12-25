#!/usr/bin/env bun
/**
 * Planted-error verification gate for effect-config presets, anti-slop rules, and effect-doctor.
 * Proves that a clean Effect 4 consumer passes every check and that each planted fault is caught
 * by the specific rule or diagnostic aimed at it.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Console, Effect, Match, Schema } from "effect";
import basePreset from "../oxlint/base.json" with { type: "json" };
import strictPreset from "../oxlint/strict-boundaries.json" with { type: "json" };
import { dependencies } from "../package.json" with { type: "json" };
import { LINT_PLANTS } from "./lint-plants.ts";

class FaultHarnessError extends Schema.TaggedError<
  FaultHarnessError,
  { readonly brand: unique symbol }
>()("FaultHarnessError", {
  message: Schema.String,
}) {}

const ROOT = path.resolve(import.meta.dirname, "..");
const EFFECT_TSGO_BIN = path.join(ROOT, "node_modules", ".bin", "effect-tsgo");
const DOCTOR_BIN = path.join(ROOT, "src", "bin.ts");

interface CommandResult {
  readonly exitCode: number;
  readonly output: string;
}

interface PlantCase {
  readonly id: string;
  readonly kind:
    "oxlint" | "tsgo" | "doctor" | "docs" | "boundaries" | "module-boundaries";
  readonly targetFile: string;
  readonly find: string;
  readonly replace: string;
  readonly addFile?: { readonly path: string; readonly content: string };
  readonly addFiles?: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
  }>;
  readonly expectedSubstring: string;
}

const runCmd = Effect.fn("runCmd")(function* (
  cmd: ReadonlyArray<string>,
  cwd: string,
) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
      const onAbort = () => {
        proc.kill();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const exitCode = await proc.exited;
        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        return {
          exitCode,
          output: `${stdout}\n${stderr}`,
        } satisfies CommandResult;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    catch: (error) =>
      new FaultHarnessError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
});

function baseFixtureFiles(): Readonly<Record<string, string>> {
  return {
    "package.json": JSON.stringify(
      {
        name: "planted-consumer",
        type: "module",
        packageManager: "bun@1.5.0",
        scripts: {
          prepare: "effect-tsgo patch --typescript --oxlint",
          typecheck: "effect-tsgo tsc --noEmit",
          lint: "effect-tsgo oxlint --type-aware",
          format: "bun fmt",
          "format:check": "bun fmt --check",
          "verify:faults": "bun scripts/verify-faults.ts",
          check: "bun run typecheck && bun run lint",
        },
        dependencies: {
          effect: "4.2.0",
        },
        devDependencies: {
          "@effect/tsgo": dependencies["@effect/tsgo"],
          "@oxlint/plugins": dependencies["@oxlint/plugins"],
          "@types/bun": "1.5.0",
          "effect-config": "0.1.0",
          oxlint: dependencies.oxlint,
          "oxlint-tsgolint": dependencies["oxlint-tsgolint"],
          typescript: dependencies.typescript,
        },
      },
      null,
      2,
    ),
    ".vscode/settings.json": JSON.stringify(
      {
        "js/ts.experimental.useTsgo": true,
        "js/ts.tsdk.path": "./node_modules/typescript/bin",
        "js/ts.tsdk.promptToUseWorkspaceVersion": true,
        "js/ts.tsdk.additionalLocations": ["./node_modules/typescript/bin"],
      },
      null,
      2,
    ),
    "bunfig.toml":
      "[run]\nbun = true\n\n[install]\nminimumReleaseAge = 86400\n\n[fmt]\nprintWidth = 80\n",
    "AGENTS.md":
      "Read `node_modules/effect/AGENTS.md` before writing Effect code.\n",
    ".github/workflows/ci.yml": [
      "name: CI",
      "on: [pull_request]",
      "jobs:",
      "  verify:",
      "    uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@main",
      "    with:",
      "      run-faults: true",
      "",
    ].join("\n"),
    Dockerfile: [
      "FROM oven/bun:1.5.0",
      "RUN bun install --frozen-lockfile --production --ignore-scripts",
      "",
    ].join("\n"),
    "tsconfig.json": JSON.stringify(
      {
        extends: "./effect-config/tsconfig/base.json",
        compilerOptions: { types: ["bun"] },
        include: ["src"],
      },
      null,
      2,
    ),
    ".oxlintrc.json": JSON.stringify(
      {
        extends: [
          path.join(
            ROOT,
            "node_modules",
            "@effect",
            "tsgo",
            "oxlint-presets",
            "recommended.json",
          ),
          "./effect-config/oxlint/strict-boundaries.json",
        ],
      },
      null,
      2,
    ),
    "src/app.ts": [
      'import { Effect, Schema } from "effect";',
      "",
      "const Item = Schema.Struct({ id: Schema.String });",
      "",
      "class LoadError extends Schema.TaggedError<",
      "  LoadError,",
      "  { readonly brand: unique symbol }",
      '>()("LoadError", {',
      "  message: Schema.String,",
      "}) {}",
      "",
      "export const decodeItem = (raw: unknown) =>",
      '  Schema.decodeUnknownSync(Item, { onExcessProperty: "error" })(raw);',
      "",
      "export const loadItem = (",
      "  load: (signal: AbortSignal) => Promise<string>,",
      ") =>",
      "  Effect.tryPromise({",
      "    try: (signal) => load(signal),",
      "    catch: (error) => new LoadError({ message: String(error) }),",
      "  });",
      "",
      "export const firstId = (items: ReadonlyArray<string>): string | undefined => {",
      "  const first = items[0];",
      "  return first;",
      "};",
      "",
      "export class SelfBoundRunner {",
      "  private readonly label: string;",
      "  constructor(label: string) {",
      "    this.label = label;",
      "  }",
      "  private describe(): string {",
      "    return this.label;",
      "  }",
      "  run() {",
      "    return Effect.gen({ self: this }, function* () {",
      "      return yield* Effect.succeed(this.describe());",
      "    });",
      "  }",
      "}",
      "",
      "export const program = Effect.gen(function* () {",
      '  yield* Effect.log("ready");',
      "  return 1;",
      "});",
      "",
    ].join("\n"),
  };
}

const PLANTS: ReadonlyArray<PlantCase> = [
  {
    id: "floating-effect-in-oxlint",
    kind: "oxlint",
    targetFile: "src/app.ts",
    find: 'yield* Effect.log("ready");',
    replace: 'Effect.log("ready");',
    expectedSubstring: "floating-effect",
  },
  {
    id: "unchecked-indexed-access",
    kind: "tsgo",
    targetFile: "src/app.ts",
    find: "export const firstId = (items: ReadonlyArray<string>): string | undefined => {",
    replace:
      "export const firstId = (items: ReadonlyArray<string>): string => {",
    expectedSubstring: "TS2322",
  },
  {
    id: "unused-private-class-member",
    kind: "tsgo",
    targetFile: "src/app.ts",
    find: "  private readonly label: string;",
    replace:
      "  private readonly label: string;\n  private readonly unusedFlag = true;",
    expectedSubstring: "TS6133",
  },
  {
    id: "unused-hash-private-class-member",
    kind: "tsgo",
    targetFile: "src/app.ts",
    find: "  private readonly label: string;",
    replace: "  private readonly label: string;\n  #unusedSecret = 1;",
    expectedSubstring: "TS6133",
  },
  {
    id: "doctor-range-pin",
    kind: "doctor",
    targetFile: "package.json",
    find: '"effect": "4.2.0"',
    replace: '"effect": "^4.2.0"',
    expectedSubstring: "effect-pin-range",
  },
  {
    id: "doctor-retired-effect-ui-package",
    kind: "doctor",
    targetFile: "package.json",
    find: '"effect": "4.2.0"',
    replace:
      '"effect": "4.2.0",\n    "@effect/ui": "https://pkg.pr.new/Effect-TS/ui/@effect/ui@d795fa2"',
    expectedSubstring: "effect-ui-retired-package",
  },
  {
    id: "doctor-retired-effect-ui-tarball",
    kind: "doctor",
    targetFile: "package.json",
    find: '"effect": "4.2.0"',
    replace:
      '"effect": "4.2.0",\n    "@effect/ui-devtools": "https://pkg.pr.new/Effect-TS/ui/@effect/ui-devtools@d795fa2"',
    expectedSubstring: "effect-ui-retired-tarball",
  },
  {
    id: "doctor-ci-missing-tsgo",
    kind: "doctor",
    targetFile: ".github/workflows/ci.yml",
    find: "uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@main",
    replace: "runs-on: ubuntu-latest\n    steps:\n      - run: bun test",
    expectedSubstring: "ci-missing-effect-tsgo-tsc",
  },
  {
    id: "doctor-self-hosted-cargo",
    kind: "doctor",
    targetFile: ".github/workflows/ci.yml",
    find: "      run-faults: true\n",
    replace:
      "      run-faults: true\n  native:\n    runs-on: [self-hosted, linux]\n    steps:\n      - run: cargo test --locked\n",
    expectedSubstring: "ci-self-hosted-rust-build",
  },
  {
    id: "doctor-self-hosted-cargo-in-script",
    kind: "doctor",
    targetFile: "package.json",
    find: '"format": "bun fmt",',
    replace: '"format": "bun fmt",\n    "postinstall": "cargo build",',
    expectedSubstring: "through script `postinstall`",
  },
  {
    id: "doctor-self-hosted-rust-in-action",
    kind: "doctor",
    targetFile: ".github/workflows/native.yml",
    find: "",
    replace: "",
    addFiles: [
      {
        path: ".github/workflows/native.yml",
        content:
          "on: push\njobs:\n  native:\n    runs-on: [self-hosted, linux]\n    steps:\n      - uses: ./.github/actions/setup\n",
      },
      {
        path: ".github/actions/setup/action.yml",
        content:
          "runs:\n  using: composite\n  steps:\n    - uses: dtolnay/rust-toolchain@stable\n",
      },
    ],
    expectedSubstring: "through the action ./.github/actions/setup",
  },
  {
    id: "doctor-self-hosted-playwright",
    kind: "doctor",
    targetFile: ".github/workflows/ci.yml",
    find: "      run-faults: true\n",
    replace:
      "      run-faults: true\n  browser:\n    runs-on: [self-hosted, linux]\n    steps:\n      - run: bunx playwright install --with-deps chromium\n",
    expectedSubstring: "ci-self-hosted-playwright",
  },
  {
    id: "doctor-self-hosted-playwright-in-script",
    kind: "doctor",
    targetFile: "package.json",
    find: '"format": "bun fmt",',
    replace:
      '"format": "bun fmt",\n    "postinstall": "playwright install chromium",',
    expectedSubstring: "through script `postinstall`",
  },
  {
    id: "doctor-production-install-missing-ignore-scripts",
    kind: "doctor",
    targetFile: "Dockerfile",
    find: "RUN bun install --frozen-lockfile --production --ignore-scripts",
    replace: "RUN bun install --frozen-lockfile --production",
    expectedSubstring: "production-install-missing-ignore-scripts",
  },
  {
    id: "doctor-bun-types-mismatch",
    kind: "doctor",
    targetFile: "package.json",
    find: '"@types/bun": "1.5.0"',
    replace: '"@types/bun": "1.4.5"',
    expectedSubstring: "bun-types-mismatch",
  },
  {
    id: "doctor-bun-dockerfile-mismatch",
    kind: "doctor",
    targetFile: "Dockerfile",
    find: "FROM oven/bun:1.5.0",
    replace: "FROM oven/bun:1.4.5-slim",
    expectedSubstring: "bun-dockerfile-mismatch",
  },
  {
    id: "doctor-bun-dockerfile-unpinned",
    kind: "doctor",
    targetFile: "Dockerfile",
    find: "FROM oven/bun:1.5.0",
    replace: "FROM oven/bun:slim",
    expectedSubstring: "bun-dockerfile-unpinned",
  },
  {
    id: "doctor-bunfig-fmt-print-width",
    kind: "doctor",
    targetFile: "bunfig.toml",
    find: "[fmt]\nprintWidth = 80\n",
    replace: "",
    expectedSubstring: "bunfig-fmt-print-width",
  },
  {
    id: "doctor-bunfig-test-timeout",
    kind: "doctor",
    targetFile: "bunfig.toml",
    find: "[fmt]\nprintWidth = 80\n",
    replace: "[fmt]\nprintWidth = 80\n\n[test]\ntimeout = 30000\n",
    expectedSubstring: "bunfig-test-timeout",
  },
  {
    id: "doctor-legacy-oxfmt",
    kind: "doctor",
    targetFile: "package.json",
    find: '"format:check": "bun fmt --check"',
    replace: '"format:check": "oxfmt --check ."',
    expectedSubstring: "formatter-oxfmt-legacy",
  },
  {
    id: "doctor-ci-missing-bun-audit",
    kind: "doctor",
    targetFile: ".github/workflows/ci.yml",
    find: "      run-faults: true",
    replace: "      run-faults: true\n      run-audit: false",
    expectedSubstring: "ci-missing-bun-audit",
  },
  {
    id: "doctor-vite-import-outside-entry",
    kind: "doctor",
    targetFile: "src/app.ts",
    find: 'import { Effect, Schema } from "effect";',
    replace:
      'import { Effect, Schema } from "effect";\nimport { document } from "virtual:effect/ui/document";\nexport const leakedDoc = document;',
    expectedSubstring: "vite-import-outside-entry",
  },
  {
    id: "doctor-vite-in-non-web-package",
    kind: "doctor",
    targetFile: "package.json",
    find: '"typescript": "7.1.2"',
    replace: '"typescript": "7.1.2",\n    "vite": "8.4.0"',
    expectedSubstring: "vite-in-non-web-package",
  },
  {
    id: "doctor-retired-effect-ui-agents-pointer",
    kind: "doctor",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md` before writing Effect code.",
    replace:
      "Read `node_modules/effect/AGENTS.md` and `node_modules/@effect/ui/AGENTS.md` before writing Effect code.",
    expectedSubstring: "agents-md-retired-effect-ui-pointer",
  },
  {
    id: "docs-disallowed-wiki",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFile: { path: "docs/wiki/stale.md", content: "# Stale wiki\n" },
    expectedSubstring: "docs-disallowed-wiki",
  },
  {
    id: "docs-skill-missing-entrypoint",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFile: {
      path: ".agents/skills/retired-lane/notes.md",
      content: "# Leftover\n",
    },
    expectedSubstring: "docs-skill-missing-entrypoint",
  },
  {
    id: "docs-shadow-codex-skills",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFile: {
      path: ".codex/skills/legacy-helper/SKILL.md",
      content: "---\nname: legacy-helper\n---\n",
    },
    expectedSubstring: "docs-shadow-codex-skills",
  },
  {
    id: "docs-wip-research",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFile: {
      path: "docs/billing-research.md",
      content: "# Billing research\n",
    },
    expectedSubstring: "docs-wip-research-file",
  },
  {
    id: "docs-broken-link",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md` before writing Effect code.",
    replace:
      "Read `node_modules/effect/AGENTS.md` before writing Effect code.\nSee [Gone](docs/adr/missing.md).",
    expectedSubstring: "docs-broken-link",
  },
  {
    id: "docs-missing-script",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md` before writing Effect code.",
    replace:
      "Read `node_modules/effect/AGENTS.md` before writing Effect code.\nRun `bun run ghost-script`.",
    expectedSubstring: "docs-missing-script",
  },
  {
    id: "docs-repeated-sentence",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFiles: ["README.md", "packages/app/README.md"].map((file) => ({
      path: file,
      content:
        "# App\n\nThe worker retries a failed upload three times and then leaves the file in the outbox for the next run.\n",
    })),
    expectedSubstring: "docs-repeated-sentence",
  },
  {
    id: "docs-temporary-target",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFiles: [
      { path: ".effect-docs.json", content: '{ "temporaryPaths": ["tasks"] }' },
      {
        path: "README.md",
        content:
          "# App\n\nThe results are in `tasks/2026-01-05-trial/notes.md`.\n",
      },
    ],
    expectedSubstring: "docs-temporary-target",
  },
  {
    id: "docs-agents-oversized",
    kind: "docs",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md` before writing Effect code.",
    replace: `Read \`node_modules/effect/AGENTS.md\` before writing Effect code.\n${"a".repeat(6_500)}`,
    expectedSubstring: "docs-agents-size",
  },
  {
    id: "boundaries-raw-json-parse",
    kind: "boundaries",
    targetFile: "src/app.ts",
    find: '  yield* Effect.log("ready");',
    replace:
      '  const raw = JSON.parse("{}");\n  yield* Effect.log(String(raw));',
    expectedSubstring: "raw-json-parse",
  },
  {
    id: "boundaries-raw-throw-native-error",
    kind: "boundaries",
    targetFile: "src/app.ts",
    find: '  yield* Effect.log("ready");',
    replace: '  throw new Error("defect");',
    expectedSubstring: "raw-throw-native-error",
  },
  {
    id: "boundaries-missing-strict-preset",
    kind: "boundaries",
    targetFile: ".oxlintrc.json",
    find: "./effect-config/oxlint/strict-boundaries.json",
    replace: "./effect-config/oxlint/base.json",
    expectedSubstring: "strict-boundaries-preset",
  },
  {
    id: "module-boundaries-circular-dependency",
    kind: "module-boundaries",
    targetFile: "AGENTS.md",
    find: "Read `node_modules/effect/AGENTS.md`",
    replace: "Read `node_modules/effect/AGENTS.md`",
    addFiles: [
      {
        path: "src/cyc-a.ts",
        content: 'import { b } from "./cyc-b.ts";\nexport const a = b;\n',
      },
      {
        path: "src/cyc-b.ts",
        content: 'import { a } from "./cyc-a.ts";\nexport const b = a;\n',
      },
    ],
    expectedSubstring: "no-circular-dependency",
  },
];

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
const decodeLintReport = Schema.decodeUnknownEffect(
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

const createTempFixture = Effect.fn("createTempFixture")(function* (
  files: Readonly<Record<string, string>>,
) {
  return yield* Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        const dir = await fs.mkdtemp(
          path.join(os.tmpdir(), "effect-config-faults-"),
        );
        await fs.symlink(
          path.join(ROOT, "node_modules"),
          path.join(dir, "node_modules"),
        );
        await fs.symlink(ROOT, path.join(dir, "effect-config"));
        for (const [relPath, content] of Object.entries(files)) {
          const fullPath = path.join(dir, relPath);
          await fs.mkdir(path.dirname(fullPath), { recursive: true });
          await fs.writeFile(fullPath, content, "utf8");
        }
        return dir;
      },
      catch: (error) =>
        new FaultHarnessError({
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
  );
});

const removeDir = (dir: string) =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: () => fs.rm(dir, { recursive: true, force: true }),
      catch: () => undefined,
    }),
  ).pipe(Effect.ignore);

/** Lints one faulty file per preset rule and names each rule that doesn't report an error in its own file. */
const missedLintPlants = Effect.gen(function* () {
  const plants = Object.entries(LINT_PLANTS).map(([rule, plant]) => {
    const folder = plant.folder ?? "src";
    const name = rule.replaceAll("/", "-");
    return {
      rule,
      path: `${folder}/${name}${folder === "tests" ? ".test" : ""}.ts`,
      code: plant.code,
    };
  });
  const dir = yield* createTempFixture({
    ...baseFixtureFiles(),
    ...Object.fromEntries(plants.map(({ path: file, code }) => [file, code])),
  });
  const { output } = yield* runCmd(
    [
      EFFECT_TSGO_BIN,
      "oxlint",
      "--type-aware",
      "--format=json",
      ...plants.map((plant) => plant.path),
    ],
    dir,
  ).pipe(Effect.ensuring(removeDir(dir)));
  const { diagnostics } = yield* decodeLintReport(output);
  const reported = new Set(
    diagnostics
      .filter(({ severity }) => severity === "error")
      .map(({ code, filename }) => `${filename} ${code}`),
  );
  return [
    ...plants
      .filter(({ rule, path: file }) => {
        const [plugin, name] = rule.includes("/")
          ? rule.split("/")
          : ["eslint", rule];
        return !reported.has(`${file} ${plugin}(${name})`);
      })
      .map(({ rule, path: file }) => `${rule}: MISSED in ${file}`),
    ...PRESET_RULES.filter((rule) => !(rule in LINT_PLANTS)).map(
      (rule) => `${rule}: NO PLANT in scripts/lint-plants.ts`,
    ),
  ];
});

/** Plants one fault in a fixture of its own. Says what went wrong unless the aimed check catches it. */
const missedPlant = Effect.fn("missedPlant")(function* (plant: PlantCase) {
  const files: Record<string, string> = { ...baseFixtureFiles() };
  if (plant.addFiles !== undefined) {
    for (const extra of plant.addFiles) {
      files[extra.path] = extra.content;
    }
  } else if (plant.addFile !== undefined) {
    files[plant.addFile.path] = plant.addFile.content;
  } else {
    const original = files[plant.targetFile];
    if (original === undefined || !original.includes(plant.find)) {
      return `${plant.id}: NOT APPLIED (target text missing in ${plant.targetFile})`;
    }
    const mutated = original.replace(plant.find, plant.replace);
    if (mutated === original) {
      return `${plant.id}: NO CHANGE`;
    }
    files[plant.targetFile] = mutated;
  }

  const plantDir = yield* createTempFixture(files);
  try {
    const cmd = Match.value(plant.kind).pipe(
      Match.when("oxlint", () => [
        EFFECT_TSGO_BIN,
        "oxlint",
        "--type-aware",
        "src/app.ts",
      ]),
      Match.when("tsgo", () => [EFFECT_TSGO_BIN, "tsc", "--noEmit"]),
      Match.when("doctor", () => ["bun", DOCTOR_BIN, "--strict", plantDir]),
      Match.when("docs", () => [
        "bun",
        DOCTOR_BIN,
        "docs",
        "--strict",
        plantDir,
      ]),
      Match.when("boundaries", () => [
        "bun",
        DOCTOR_BIN,
        "boundaries",
        "--strict",
        plantDir,
      ]),
      Match.when("module-boundaries", () => [
        "bun",
        DOCTOR_BIN,
        "module-boundaries",
        "--strict",
        plantDir,
      ]),
      Match.exhaustive,
    );
    const res = yield* runCmd(cmd, plantDir);
    return res.exitCode !== 0 && res.output.includes(plant.expectedSubstring)
      ? undefined
      : `${plant.id}: MISSED (exit=${String(res.exitCode)}, expected "${plant.expectedSubstring}")\n${res.output.slice(0, 400)}`;
  } finally {
    yield* removeDir(plantDir);
  }
});

const main = Effect.gen(function* () {
  const cleanDir = yield* createTempFixture(baseFixtureFiles());
  try {
    const cleanOxlint = yield* runCmd(
      [EFFECT_TSGO_BIN, "oxlint", "--type-aware", "src/app.ts"],
      cleanDir,
    );
    if (cleanOxlint.exitCode !== 0) {
      yield* Console.error(`CLEAN OXLINT FAILED:\n${cleanOxlint.output}`);
      return 1;
    }
    const cleanTsgo = yield* runCmd(
      [EFFECT_TSGO_BIN, "tsc", "--noEmit"],
      cleanDir,
    );
    if (cleanTsgo.exitCode !== 0) {
      yield* Console.error(`CLEAN TSGO FAILED:\n${cleanTsgo.output}`);
      return 1;
    }
    const cleanDoctor = yield* runCmd(
      ["bun", DOCTOR_BIN, "--strict", cleanDir],
      cleanDir,
    );
    if (cleanDoctor.exitCode !== 0) {
      yield* Console.error(`CLEAN DOCTOR FAILED:\n${cleanDoctor.output}`);
      return 1;
    }
    const cleanDocs = yield* runCmd(
      ["bun", DOCTOR_BIN, "docs", "--strict", cleanDir],
      cleanDir,
    );
    if (cleanDocs.exitCode !== 0) {
      yield* Console.error(`CLEAN DOCS FAILED:\n${cleanDocs.output}`);
      return 1;
    }
    const cleanBoundaries = yield* runCmd(
      ["bun", DOCTOR_BIN, "boundaries", "--strict", cleanDir],
      cleanDir,
    );
    if (cleanBoundaries.exitCode !== 0) {
      yield* Console.error(
        `CLEAN BOUNDARIES FAILED:\n${cleanBoundaries.output}`,
      );
      return 1;
    }
    const cleanModBoundaries = yield* runCmd(
      ["bun", DOCTOR_BIN, "module-boundaries", "--strict", cleanDir],
      cleanDir,
    );
    if (cleanModBoundaries.exitCode !== 0) {
      yield* Console.error(
        `CLEAN MODULE-BOUNDARIES FAILED:\n${cleanModBoundaries.output}`,
      );
      return 1;
    }
  } finally {
    yield* removeDir(cleanDir);
  }

  const missed = yield* Effect.forEach(PLANTS, missedPlant, {
    concurrency: 4,
  });
  const failures = [
    ...(yield* missedLintPlants),
    ...missed.filter((failure) => failure !== undefined),
  ];
  const total =
    PLANTS.length +
    new Set([...PRESET_RULES, ...Object.keys(LINT_PLANTS)]).size;
  const caught = total - failures.length;

  if (failures.length > 0) {
    yield* Console.error(
      `Planted-fault verification failed (${String(caught)}/${String(total)} caught):\n${failures.join("\n")}`,
    );
    return 1;
  }

  yield* Console.log(
    `PASS: clean fixture green across oxlint/tsgo/doctor; ${String(caught)}/${String(total)} planted faults caught by aimed checks.`,
  );
  return 0;
});

process.exitCode = await Effect.runPromise(main);
