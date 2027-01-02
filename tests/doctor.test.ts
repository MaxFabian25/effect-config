import { describe, expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import {
  DoctorFileSystem,
  extractDockerfileBunVersions,
  extractImportedSpecifiers,
  formatReport,
  hasCombinedTypeCheck,
  inspectRepositories,
  inspectRepository,
  isViteBoundarySpecifier,
  parseExactBunPackageManager,
} from "../src/doctor.ts";
import { DoctorGitHub, parseGitHubRepositoryUrl } from "../src/github.ts";
import type { GitHubProtectionState, GitHubRepoRef } from "../src/github.ts";
import { makeMemoryFs } from "./memory-fs.ts";
import { Sandbox } from "./sandbox.ts";

const CLEAN_PACKAGE = {
  name: "clean-app",
  packageManager: "bun@1.4.5",
  repository: {
    type: "git",
    url: "https://github.com/example/clean-app.git",
  },
  scripts: {
    prepare: "effect-tsgo patch --typescript --oxlint",
    typecheck: "effect-tsgo tsc --noEmit",
    lint: "effect-tsgo oxlint --type-aware",
    format: "bun fmt",
    "format:check": "bun fmt --check",
    check: "bun run typecheck && bun run lint",
  },
  dependencies: {
    effect: "4.2.0",
    "@effect/platform-bun": "4.2.0",
    "@effect/sql-pg": "4.2.0",
  },
  devDependencies: {
    "@effect/tsgo": "0.74.1",
    "@effect/ui-devtools": "4.2.0",
    "@oxlint/plugins": "1.95.0",
    alchemy: "2.0.0-beta.87",
    "effect-config": "0.1.0",
    oxlint: "1.95.0",
    "oxlint-tsgolint": "7.0.2009",
    typescript: "7.0.2",
  },
};
/** The clean package.json with these fields in place of its own. */
const manifest = (fields: Readonly<Record<string, unknown>>) =>
  JSON.stringify({ ...CLEAN_PACKAGE, ...fields });

function makeCleanRepoFiles(root: string): Record<string, string> {
  return {
    [`${root}/package.json`]: JSON.stringify(CLEAN_PACKAGE),
    [`${root}/.vscode/settings.json`]: JSON.stringify({
      "js/ts.experimental.useTsgo": true,
      "js/ts.tsdk.path": "./node_modules/typescript/bin",
      "js/ts.tsdk.promptToUseWorkspaceVersion": true,
      "js/ts.tsdk.additionalLocations": ["./node_modules/typescript/bin"],
    }),
    [`${root}/bunfig.toml`]: `[run]\nbun = true\n\n[install]\nminimumReleaseAge = 86400\n\n[fmt]\nprintWidth = 80\n`,
    [`${root}/tsconfig.json`]: `// JSONC comment\n{\n  "extends": "effect-config/tsconfig/ui.json",\n  "compilerOptions": {\n    "types": ["bun"],\n  },\n}\n`,
    [`${root}/node_modules/effect-config/tsconfig/base.json`]: JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        plugins: [
          {
            name: "@effect/language-service",
            allowedUnstableApis: [
              "effect/http",
              "effect/sql",
              "@effect/sql-pg",
            ],
          },
        ],
      },
    }),
    [`${root}/node_modules/effect-config/tsconfig/ui.json`]: JSON.stringify({
      extends: "./base.json",
      compilerOptions: {
        plugins: [
          {
            name: "@effect/language-service",
            allowedExperimentalApis: ["@effect/ui-devtools"],
            allowedUnstableApis: [
              "effect/http",
              "effect/sql",
              "effect/ui",
              "@effect/sql-pg",
            ],
          },
        ],
      },
    }),
    [`${root}/.oxlintrc.json`]: JSON.stringify({
      extends: [
        "./node_modules/@effect/tsgo/oxlint-presets/recommended.json",
        "./node_modules/effect-config/oxlint/base.json",
      ],
      overrides: [
        {
          files: ["**/*.js", "**/*.mjs", "**/*.{js,jsx,mjs,cjs}"],
          rules: {
            "typescript/no-unsafe-assignment": "off",
          },
        },
      ],
    }),
    [`${root}/.gitignore`]: "node_modules/\ndist/\n.alchemy/\n.env\n.env.*\n",
    [`${root}/AGENTS.md`]:
      "Read `node_modules/effect/AGENTS.md` before editing Effect code.\n",
    [`${root}/.github/workflows/ci.yml`]: [
      "name: CI",
      "on: [pull_request]",
      "jobs:",
      "  verify:",
      "    uses: example/effect-config/.github/workflows/effect-verify.yml@main",
      "",
    ].join("\n"),
  };
}

describe("effect-doctor", () => {
  it.effect(
    "clean repo extending effect-config/tsconfig/ui.json passes with zero errors and warnings",
    () =>
      Effect.gen(function* () {
        const report = yield* inspectRepositories(["/repo"]);
        expect(report.totalErrors).toBe(0);
        expect(report.totalWarnings).toBe(0);
        expect(report.exitCode).toBe(0);
        expect(report.repos[0]?.effectVersion).toBe("4.2.0");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs(makeCleanRepoFiles("/repo")),
        ),
      ),
  );

  it.effect(
    "detects range pins and co-released @effect/* version mismatch",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/package.json"] = manifest({
        name: "bad-pins",
        dependencies: {
          effect: "^4.1.6",
          "@effect/platform-bun": "4.1.6",
          "@effect/sql-pg": "4.1.5",
        },
        devDependencies: {
          "@effect/tsgo": "0.73.7",
          oxlint: "1.95.0",
          "@oxlint/plugins": "1.95.0",
          "oxlint-tsgolint": "7.0.2008",
        },
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("effect-pin-range");
        expect(codes).toContain("effect-version-parity");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect.each([
    ["0.73.7", "7.0.2009"],
    ["0.74.3", "7.0.2008"],
    ["0.79.0", "7.0.2009"],
  ] as const)(
    "detects lint toolchain version mismatches for @effect/tsgo %s without installed dependencies",
    ([tsgoVersion, tsgolintVersion]) => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/package.json"] = manifest({
        name: "bad-lint-pins",
        dependencies: { effect: "4.1.6" },
        devDependencies: {
          "@effect/tsgo": tsgoVersion,
          oxlint: "1.95.0",
          "@oxlint/plugins": "1.94.0",
          "oxlint-tsgolint": tsgolintVersion,
        },
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("oxlint-plugins-mismatch");
        expect(codes).toContain("tsgo-tsgolint-incompatible");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect(
    "reads supported oxlint-tsgolint versions from matching platform upstream.json without reading effect-tsgo.cjs",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/package.json"] = manifest({
        name: "upstream-only",
        dependencies: { effect: "4.2.2" },
        devDependencies: {
          "@effect/tsgo": "0.99.0",
          oxlint: "1.98.0",
          "@oxlint/plugins": "1.98.0",
          "oxlint-tsgolint": "7.1.1000",
        },
      });
      files["/repo/node_modules/@effect/tsgo/package.json"] = JSON.stringify({
        name: "@effect/tsgo",
        version: "0.99.0",
      });
      const platformDir = `/repo/node_modules/@effect/tsgo-${process.platform}-${process.arch}`;
      files[`${platformDir}/package.json`] = JSON.stringify({
        name: `@effect/tsgo-${process.platform}-${process.arch}`,
        version: "0.99.0",
      });
      files[`${platformDir}/lib/upstream.json`] = JSON.stringify({
        schemaVersion: 5,
        components: {
          "oxlint-tsgolint": {
            "7.1.2000": {},
          },
        },
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const finding = summary.findings.find(
          (f) => f.code === "tsgo-tsgolint-incompatible",
        );
        expect(finding?.message).toContain("7.1.2000");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect.each([
    ["stale version", "0.74.1"],
    ["missing manifest", undefined],
  ] as const)(
    "ignores platform upstream.json and falls back to effect-tsgo.cjs when platform package.json has %s",
    ([, platformVersion]) => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/package.json"] = manifest({
        name: "stale-platform",
        dependencies: { effect: "4.2.2" },
        devDependencies: {
          "@effect/tsgo": "0.99.0",
          oxlint: "1.98.0",
          "@oxlint/plugins": "1.98.0",
          "oxlint-tsgolint": "7.1.2000",
        },
      });
      files["/repo/node_modules/@effect/tsgo/package.json"] = JSON.stringify({
        name: "@effect/tsgo",
        version: "0.99.0",
      });
      files["/repo/node_modules/@effect/tsgo/dist/effect-tsgo.cjs"] = [
        "var components = {",
        '\t"oxlint-tsgolint": {',
        '\t\t"7.1.2000": {}',
        "\t}",
        "};",
      ].join("\n");
      const platformDir = `/repo/node_modules/@effect/tsgo-${process.platform}-${process.arch}`;
      if (platformVersion !== undefined) {
        files[`${platformDir}/package.json`] = JSON.stringify({
          name: `@effect/tsgo-${process.platform}-${process.arch}`,
          version: platformVersion,
        });
      }
      files[`${platformDir}/lib/upstream.json`] = JSON.stringify({
        schemaVersion: 5,
        components: {
          "oxlint-tsgolint": {
            "7.0.2009": {},
          },
        },
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        expect(
          summary.findings.some((f) => f.code === "tsgo-tsgolint-incompatible"),
        ).toBe(false);
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect.each([
    [
      "multiline dynamic import",
      'export const x = import(\n  "virt\\\nual:secret"\n);\n',
    ],
    [
      "multiline from clause",
      'import { x } from\n  "v\\ite";\nexport const y = x;\n',
    ],
    [
      "multiline require with CRLF",
      'export const x = require(\n  "virt\\\r\nual:secret"\n);\n',
    ],
    ["escaped template literal", "export const x = import(\n  `v\\ite`\n);\n"],
  ] as const)("catches %s despite the fast pre-filter", ([, code]) => {
    const files = makeCleanRepoFiles("/repo");
    files["/repo/src/escaped.ts"] = code;

    return Effect.gen(function* () {
      const summary = yield* inspectRepository("/repo");
      expect(
        summary.findings.some((f) => f.code === "vite-import-outside-entry"),
      ).toBe(true);
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
  });

  it.effect(
    "detects retired @effect/ui*, archived pkg.pr.new tarballs, @effect/ui-devtools parity, and multi-repo effect version drift",
    () => {
      const files: Record<string, string> = {
        ...makeCleanRepoFiles("/repo-a"),
        ...makeCleanRepoFiles("/repo-b"),
        ...makeCleanRepoFiles("/repo-c"),
        "/repo-b/package.json": manifest({
          name: "app-b",
          dependencies: {
            effect: "4.1.7",
          },
          devDependencies: {
            "@effect/tsgo": "0.74.1",
            "@effect/ui-devtools": "4.2.0",
            oxlint: "1.95.0",
            "@oxlint/plugins": "1.95.0",
            "oxlint-tsgolint": "7.0.2009",
          },
        }),
        "/repo-c/package.json": manifest({
          name: "app-c",
          dependencies: {
            effect: "4.2.0",
            "@effect/ui": "https://pkg.pr.new/Effect-TS/ui/@effect/ui@main",
            "@effect/ui-kit":
              "https://pkg.pr.new/Effect-TS/ui/@effect/ui-kit@d795fa2",
          },
          devDependencies: {
            "@effect/ui-devtools":
              "https://pkg.pr.new/Effect-TS/ui/@effect/ui-devtools@22128c6",
          },
        }),
      };

      return Effect.gen(function* () {
        const report = yield* inspectRepositories(
          ["/repo-a", "/repo-b", "/repo-c"],
          {
            strict: true,
          },
        );
        const repoBCodes =
          report.repos[1]?.findings.map((finding) => finding.code) ?? [];
        expect(repoBCodes).toContain("effect-version-parity");

        const repoCCodes =
          report.repos[2]?.findings.map((finding) => finding.code) ?? [];
        expect(repoCCodes).toContain("effect-ui-retired-package");
        expect(repoCCodes).toContain("effect-ui-retired-tarball");
        expect(report.exitCode).toBe(1);

        // Multi-repo effect version drift check
        const driftFiles: Record<string, string> = {
          ...makeCleanRepoFiles("/drift-a"),
          ...makeCleanRepoFiles("/drift-b"),
          "/drift-b/package.json": manifest({
            name: "drift-b",
            dependencies: {
              effect: "4.1.7",
            },
            devDependencies: {
              "@effect/tsgo": "0.74.1",
              oxlint: "1.95.0",
              "@oxlint/plugins": "1.95.0",
              "oxlint-tsgolint": "7.0.2009",
            },
          }),
        };
        const driftReport = yield* inspectRepositories(
          ["/drift-a", "/drift-b"],
          { strict: true },
        ).pipe(
          Effect.provideService(DoctorFileSystem, makeMemoryFs(driftFiles)),
        );
        expect(
          driftReport.crossRepoFindings.map((finding) => finding.code),
        ).toContain("cross-repo-effect-version-drift");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect(
    "warns when effect/ui or @effect/ui-devtools stability allowlists are missing from tsconfig.json",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/tsconfig.json"] = JSON.stringify({
        extends: "effect-config/tsconfig/base.json",
      });
      files["/repo/src/view.ts"] =
        'import { Component } from "effect/ui";\nexport { Component };\n';

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("tsconfig-effect-ui-allowlist");
        expect(codes).toContain("tsconfig-effect-ui-devtools-allowlist");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  const withAge = (age: string, extra = "") => `[run]
bun = true
[fmt]
printWidth = 80
[install]
minimumReleaseAge = ${age}
${extra}
`;
  const ageError = ["bunfig-minimum-release-age"];
  it.effect.each<[string, string, string[]]>([
    [
      "rejects 60 seconds despite a one-day multiline example",
      withAge("60", 'example = """\nminimumReleaseAge = 86400\n"""'),
      ageError,
    ],
    [
      "accepts one day despite a 60-second multiline example",
      withAge("86400", 'example = """\nminimumReleaseAge = 60\n"""'),
      [],
    ],
    [
      "accepts a leading plus and other keys",
      withAge("+86400", "exact = true"),
      [],
    ],
    ["rejects just under one day", withAge("86399"), ageError],
    ["accepts more than one day", withAge("86401"), []],
    ["rejects a quoted number", withAge('"86400"'), ageError],
    ["rejects infinity", withAge("inf"), ageError],
  ])("bunfig.toml %s", ([_name, toml, expected]) => {
    const files = makeCleanRepoFiles("/repo");
    files["/repo/bunfig.toml"] = toml;

    return Effect.gen(function* () {
      const { findings, errorCount } = yield* inspectRepository("/repo");
      expect(findings.map(({ code }) => code)).toEqual(expected);
      expect(errorCount).toBe(expected.length);
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
  });

  it.effect("warns about a test time limit that Bun ignores", () => {
    const files = makeCleanRepoFiles("/repo");
    files["/repo/bunfig.toml"] = withAge("86400", "[test]\ntimeout = 30000");

    return Effect.gen(function* () {
      const { findings } = yield* inspectRepository("/repo");
      expect(findings).toMatchObject([
        {
          code: "bunfig-test-timeout",
          severity: "warn",
          file: "bunfig.toml",
        },
      ]);
      expect(findings[0]?.message).toContain("bun test --timeout 30000");
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
  });

  it.effect(
    "locates invalid TOML without printing configuration values",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/bunfig.toml"] = withAge(
        "86400",
        'registry = "example-unclosed',
      );

      return Effect.gen(function* () {
        const { findings } = yield* inspectRepository("/repo");
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          code: "bunfig-invalid",
          severity: "error",
          file: "bunfig.toml",
        });
        expect(findings[0]?.message).toContain("line 7");
        expect(findings[0]?.message).not.toContain("example-unclosed");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect.each([
    "[run]\nbun = false\n[install]\nminimumReleaseAge = 60\n",
    '[run]\nbun = "true"\n[fmt]\nprintWidth = "80"\n',
    "",
  ])("reports each wrong or absent bunfig.toml setting (%#)", (toml) => {
    const files = makeCleanRepoFiles("/repo");
    files["/repo/bunfig.toml"] = toml;

    return Effect.gen(function* () {
      const summary = yield* inspectRepository("/repo");
      const codes = summary.findings.map((finding) => finding.code);
      expect(codes).toContain("bunfig-run-bun");
      expect(codes).toContain("bunfig-minimum-release-age");
      expect(codes).toContain("bunfig-fmt-print-width");
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
  });

  it.effect(
    "detects missing tsconfig strictness, missing plugin, oxlint grandfathering, global stability disables, gitignore gaps, and missing AGENTS.md pointer",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/tsconfig.json"] = JSON.stringify({
        compilerOptions: {
          strict: false,
        },
      });
      files["/repo/.oxlintrc.json"] = JSON.stringify({
        rules: {
          "effecttsgo/experimental-api-usage": "off",
          "effecttsgo/unstable-api-usage": ["off"],
        },
        overrides: [
          {
            files: ["src/legacy.ts", "**/*.{js,ts}"],
            rules: { "typescript/no-explicit-any": "off" },
          },
        ],
      });
      files["/repo/.gitignore"] = "node_modules/\ndist/\n";
      files["/repo/AGENTS.md"] = "# Project\nNo Effect docs here.\n";

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("tsconfig-strict");
        expect(codes).toContain("tsconfig-exact-optional-property-types");
        expect(codes).toContain("tsconfig-effect-plugin");
        expect(codes).toContain("oxlint-disabled-experimental-api");
        expect(codes).toContain("oxlint-disabled-unstable-api");
        expect(codes).toContain("oxlint-grandfathering-override");
        expect(codes).toContain("gitignore-missing-env");
        expect(codes).toContain("gitignore-missing-alchemy");
        expect(codes).toContain("agents-md-missing-effect-pointer");

        const formatted = formatReport({
          repos: [summary],
          crossRepoFindings: [],
          totalErrors: summary.errorCount,
          totalWarnings: summary.warnCount,
          exitCode: 1,
        });
        expect(formatted).toContain("FAIL  clean-app");
        expect(formatted).toContain("oxlint-grandfathering-override");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect("flags retired node_modules/@effect/ui*/AGENTS.md pointers", () => {
    const files = makeCleanRepoFiles("/repo");
    files["/repo/AGENTS.md"] =
      "Read `node_modules/effect/AGENTS.md` and `node_modules/@effect/ui/AGENTS.md`.\n";

    return Effect.gen(function* () {
      const summary = yield* inspectRepository("/repo");
      const finding = summary.findings.find(
        (f) => f.code === "agents-md-retired-effect-ui-pointer",
      );
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
      expect(finding?.file).toBe("AGENTS.md");
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
  });

  it.effect(
    "allows tightening-only overrides on TypeScript files when no rules are disabled",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/.oxlintrc.json"] = JSON.stringify({
        extends: ["./node_modules/effect-config/oxlint/base.json"],
        overrides: [
          {
            files: ["src/**"],
            rules: { "effecttsgo/node-builtin-import": "error" },
          },
        ],
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).not.toContain("oxlint-grandfathering-override");
        expect(summary.errorCount).toBe(0);
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect(
    "detects untyped JS tests, copied anti-slop, missing unchecked index, and CI workflow gaps",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/tests/legacy.test.mjs"] = "export {};\n";
      files["/repo/tools/oxlint/anti-slop/index.ts"] = "export default {};\n";
      files["/repo/.github/workflows/ci.yml"] = [
        "name: CI",
        "on: [pull_request]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bun test",
        "",
      ].join("\n");
      files["/repo/package.json"] = JSON.stringify({
        name: "leaky-app",
        packageManager: "bun@1.4.5",
        scripts: {
          typecheck: "effect-tsgo tsc --noEmit",
          lint: "effect-tsgo oxlint --type-aware",
          check: "bun run typecheck && bun run lint",
        },
        dependencies: { effect: "4.1.6" },
        devDependencies: {
          "@effect/tsgo": "0.73.7",
          "@oxlint/plugins": "1.95.0",
          "effect-config": "0.1.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2008",
        },
      });
      files["/repo/.oxlintrc.json"] = JSON.stringify({
        extends: [
          "./node_modules/@effect/tsgo/oxlint-presets/recommended.json",
        ],
      });
      files["/repo/tsconfig.json"] = JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          plugins: [{ name: "@effect/language-service" }],
        },
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo");
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("tsconfig-unchecked-indexed-access");
        expect(codes).toContain("oxlint-copied-anti-slop");
        expect(codes).toContain("oxlint-extends-effect-config");
        expect(codes).toContain("untyped-js-tests");
        expect(codes).toContain("ci-missing-effect-tsgo-tsc");
        expect(codes).toContain("ci-missing-oxlint");
        expect(codes).toContain("ci-missing-format-check");
        expect(codes).toContain("ci-missing-bun-audit");
        expect(codes).toContain("ci-missing-actionlint");
      }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs(files)));
    },
  );

  it.effect(
    "detects missing prepare tsgo patch, missing or incomplete .vscode/settings.json, legacy prettier and oxfmt, and missing format:check",
    () => {
      const missingFiles = makeCleanRepoFiles("/repo");
      delete missingFiles["/repo/.vscode/settings.json"];
      missingFiles["/repo/package.json"] = JSON.stringify({
        name: "legacy-app",
        packageManager: "bun@1.4.5",
        scripts: {
          typecheck: "effect-tsgo tsc --noEmit",
          lint: "effect-tsgo oxlint --type-aware",
          format: "prettier --write .",
          check: "bun run typecheck && bun run lint",
        },
        dependencies: { effect: "4.1.6" },
        devDependencies: {
          "@effect/tsgo": "0.73.7",
          "@oxlint/plugins": "1.95.0",
          "effect-config": "0.1.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2008",
          prettier: "3.9.10",
          typescript: "7.0.2",
        },
      });

      const incompleteFiles = makeCleanRepoFiles("/repo-b");
      incompleteFiles["/repo-b/.vscode/settings.json"] = JSON.stringify({
        "js/ts.experimental.useTsgo": false,
      });
      incompleteFiles["/repo-b/.oxfmtrc.json"] = JSON.stringify({
        printWidth: 80,
      });
      incompleteFiles["/repo-b/package.json"] = JSON.stringify({
        name: "partial-app",
        packageManager: "bun@1.4.5",
        scripts: {
          prepare: "echo custom",
          typecheck: "effect-tsgo tsc --noEmit",
          lint: "effect-tsgo oxlint --type-aware",
          "format:check": "oxfmt --check .",
          check: "bun run typecheck && bun run lint",
        },
        dependencies: { effect: "4.1.6" },
        devDependencies: {
          "@effect/tsgo": "0.73.7",
          "@oxlint/plugins": "1.95.0",
          "effect-config": "0.1.0",
          oxfmt: "0.80.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2008",
          typescript: "7.0.2",
        },
      });

      return Effect.gen(function* () {
        const missingSummary = yield* inspectRepository("/repo");
        const missingCodes = missingSummary.findings.map(
          (finding) => finding.code,
        );
        expect(missingCodes).toContain("scripts-missing-prepare-tsgo-patch");
        expect(missingCodes).toContain("vscode-ts7-settings-missing");
        expect(missingCodes).toContain("formatter-prettier-legacy");
        expect(missingCodes).toContain("scripts-missing-format-check");

        const incompleteSummary = yield* inspectRepository("/repo-b");
        const incompleteCodes = incompleteSummary.findings.map(
          (finding) => finding.code,
        );
        expect(incompleteCodes).toContain("scripts-prepare-no-tsgo-patch");
        expect(incompleteCodes).toContain("vscode-ts7-settings-incomplete");
        expect(incompleteCodes).toContain("formatter-oxfmt-legacy");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({ ...missingFiles, ...incompleteFiles }),
        ),
      );
    },
  );

  it.effect(
    "audits GitHub rulesets with --github and flags missing TypeScript required status checks",
    () => {
      const files = makeCleanRepoFiles("/repo");
      files["/repo/.github/workflows/verification.yml"] = [
        "name: Verify",
        "on: [pull_request]",
        "jobs:",
        "  verify:",
        "    name: Portable verification",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: echo ok",
        "  typescript:",
        "    name: TypeScript",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bun run check && bun run format:check && actionlint",
        "",
      ].join("\n");

      const partialProtection: GitHubProtectionState = {
        defaultBranch: "main",
        hasProtectionOrRuleset: true,
        requiresPullRequest: true,
        requiredStatusChecks: ["Portable verification"],
      };

      const fakeGitHub = DoctorGitHub.of({
        inspectDefaultBranchProtection: () => Effect.succeed(partialProtection),
      });

      expect(
        parseGitHubRepositoryUrl("https://github.com/example/clean-app.git"),
      ).toEqual({
        host: "github.com",
        owner: "example",
        repo: "clean-app",
      });
      expect(
        parseGitHubRepositoryUrl("git@enterprise.ghe.com:org/repo.git"),
      ).toEqual({
        host: "enterprise.ghe.com",
        owner: "org",
        repo: "repo",
      });

      return Effect.gen(function* () {
        const summary = yield* inspectRepository("/repo", { github: true });
        const codes = summary.findings.map((finding) => finding.code);
        expect(codes).toContain("github-ruleset-missing-ts-check");
      }).pipe(
        Effect.provideService(DoctorFileSystem, makeMemoryFs(files)),
        Effect.provideService(DoctorGitHub, fakeGitHub),
      );
    },
  );

  it.effect(
    "detects production bun install without --ignore-scripts when package.json defines prepare",
    () => {
      const badFiles = makeCleanRepoFiles("/repo-bad");
      badFiles["/repo-bad/Dockerfile"] =
        "FROM oven/bun:1.4.5\nRUN bun run build && bun install --frozen-lockfile --production\n";
      badFiles["/repo-bad/.github/workflows/deploy.yml"] =
        "name: Deploy\non: [workflow_dispatch]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun install --frozen-lockfile --production\n";

      const goodFiles = makeCleanRepoFiles("/repo-good");
      goodFiles["/repo-good/Dockerfile"] =
        "FROM oven/bun:1.4.5\nRUN bun run build && bun install --frozen-lockfile --production --ignore-scripts\n";
      goodFiles["/repo-good/.github/workflows/deploy.yml"] =
        "name: Deploy\non: [workflow_dispatch]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun install --frozen-lockfile --production --ignore-scripts\n";

      return Effect.gen(function* () {
        const badSummary = yield* inspectRepository("/repo-bad");
        const badHits = badSummary.findings.filter(
          (f) => f.code === "production-install-missing-ignore-scripts",
        );
        expect(badHits.length).toBe(2);
        expect(badHits.map((f) => f.file)).toContain("Dockerfile");
        expect(badHits.map((f) => f.file)).toContain(
          ".github/workflows/deploy.yml",
        );

        const goodSummary = yield* inspectRepository("/repo-good");
        expect(goodSummary.errorCount).toBe(0);
        expect(goodSummary.warnCount).toBe(0);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({ ...badFiles, ...goodFiles }),
        ),
      );
    },
  );

  test("extracts module specifiers while ignoring comments, strings, vitest, and member calls", () => {
    const source = [
      '// import { nope } from "virtual:commented"',
      '/* import { nope2 } from "vite" */',
      "const doc = 'import { x } from \"vite\"';",
      'const tmpl = `import { y } from "virtual:in-template"`;',
      'const cfg = { from: "vite" };',
      'const ignored = loader.import("vite");',
      'import { describe } from "vitest";',
      'import { document } from "virtual:effect/ui/document";',
      'import { legacyDocument } from "virtual:@effect/ui/document";',
      'import type { Plugin } from "vite";',
      'export { plugin } from "effect/ui/html/HtmlServerVite";',
      'export { md } from "effect/ui/html/MarkdownVite";',
      'export { legacyPlugin } from "@effect/ui/html/HtmlServerVite";',
      'export { dev } from "@effect/ui-devtools/node/DevToolsVite";',
      'import "virtual:side-effect";',
      'const dyn = await import("vite/client");',
      "export { doc, tmpl, cfg, ignored, describe, document, legacyDocument, dyn };",
      "export type { Plugin };",
    ].join("\n");

    const specs = extractImportedSpecifiers(source);
    expect(specs).toEqual([
      "vitest",
      "virtual:effect/ui/document",
      "virtual:@effect/ui/document",
      "vite",
      "effect/ui/html/HtmlServerVite",
      "effect/ui/html/MarkdownVite",
      "@effect/ui/html/HtmlServerVite",
      "@effect/ui-devtools/node/DevToolsVite",
      "virtual:side-effect",
      "vite/client",
    ]);
    expect(specs.filter(isViteBoundarySpecifier)).toEqual(specs.slice(1));
  });

  it.effect(
    "enforces Vite boundary: allows thin entry files in web apps and flags leaks or non-web Vite deps",
    () => {
      const cleanWebFiles = makeCleanRepoFiles("/web-app");
      cleanWebFiles["/web-app/package.json"] = manifest({
        name: "clean-web-app",
        dependencies: {
          effect: "4.2.0",
        },
        devDependencies: {
          "@effect/tsgo": "0.74.1",
          "@oxlint/plugins": "1.95.0",
          "@tailwindcss/vite": "4.3.5",
          "effect-config": "0.1.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2009",
          typescript: "7.0.2",
          vite: "8.4.0",
        },
      });
      cleanWebFiles["/web-app/vite.config.ts"] =
        'import { defineConfig } from "vite";\nimport { plugin } from "effect/ui/html/HtmlServerVite";\nexport default defineConfig({ plugins: [plugin()] });\n';
      cleanWebFiles["/web-app/src/entry.server.ts"] =
        'import { document } from "virtual:effect/ui/document";\nexport { document };\n';
      cleanWebFiles["/web-app/server/vite-entry.ts"] =
        'import { document } from "virtual:effect/ui/document";\nexport { document };\n';
      cleanWebFiles["/web-app/src/server.ts"] =
        '// docs mention: import { document } from "virtual:effect/ui/document"\nimport { Effect } from "effect";\nexport const ok = Effect.succeed(1);\n';

      const devtoolsWebFiles = makeCleanRepoFiles("/devtools-web");
      devtoolsWebFiles["/devtools-web/package.json"] = manifest({
        name: "devtools-web-app",
        dependencies: {
          effect: "4.2.0",
        },
        devDependencies: {
          "@effect/tsgo": "0.74.1",
          "@effect/ui-devtools": "4.2.0",
          "@oxlint/plugins": "1.95.0",
          "effect-config": "0.1.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2009",
          typescript: "7.0.2",
          vite: "8.4.0",
        },
      });
      devtoolsWebFiles["/devtools-web/vite.config.ts"] =
        'import { defineConfig } from "vite";\nexport default defineConfig({});\n';

      const leakedWebFiles = { ...cleanWebFiles };
      const leakedFiles: Record<string, string> = {};
      for (const [k, v] of Object.entries(leakedWebFiles)) {
        leakedFiles[k.replace("/web-app", "/leaked-web")] = v;
      }
      leakedFiles["/leaked-web/src/server.ts"] =
        'import { document } from "virtual:effect/ui/document";\nexport { document };\n';
      leakedFiles["/leaked-web/ui/view.ts"] =
        'import type { ViteDevServer } from "vite";\nimport { dev } from "@effect/ui-devtools/node/DevToolsVite";\nexport { dev };\nexport type S = ViteDevServer;\n';

      const nonWebViteFiles = makeCleanRepoFiles("/non-web");
      nonWebViteFiles["/non-web/package.json"] = manifest({
        name: "cli-with-vite",
        dependencies: { effect: "4.2.0" },
        devDependencies: {
          "@effect/tsgo": "0.74.1",
          "@oxlint/plugins": "1.95.0",
          "effect-config": "0.1.0",
          oxlint: "1.95.0",
          "oxlint-tsgolint": "7.0.2009",
          typescript: "7.0.2",
          vite: "8.4.0",
        },
      });
      nonWebViteFiles["/non-web/vite.config.ts"] =
        'import { defineConfig } from "vite";\nexport default defineConfig({});\n';

      return Effect.gen(function* () {
        const cleanSummary = yield* inspectRepository("/web-app");
        expect(cleanSummary.errorCount).toBe(0);
        expect(cleanSummary.warnCount).toBe(0);

        const devtoolsSummary = yield* inspectRepository("/devtools-web");
        expect(devtoolsSummary.errorCount).toBe(0);
        expect(devtoolsSummary.warnCount).toBe(0);

        const leakedSummary = yield* inspectRepository("/leaked-web");
        const leakFindings = leakedSummary.findings.filter(
          (f) => f.code === "vite-import-outside-entry",
        );
        expect(leakFindings.length).toBe(2);
        expect(leakFindings.map((f) => f.file)).toContain("src/server.ts");
        expect(leakFindings.map((f) => f.file)).toContain("ui/view.ts");

        const nonWebSummary = yield* inspectRepository("/non-web");
        const nonWebFindings = nonWebSummary.findings.filter(
          (f) => f.code === "vite-in-non-web-package",
        );
        expect(nonWebFindings.length).toBe(1);
        expect(nonWebFindings[0]?.file).toBe("package.json");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...cleanWebFiles,
            ...devtoolsWebFiles,
            ...leakedFiles,
            ...nonWebViteFiles,
          }),
        ),
      );
    },
  );

  it.effect(
    "enforces Bun pin parity across packageManager, @types/bun, and Dockerfiles",
    () => {
      expect(parseExactBunPackageManager("bun@1.5.0")).toBe("1.5.0");
      expect(parseExactBunPackageManager("bun@^1.5.0")).toBeUndefined();
      expect(parseExactBunPackageManager("pnpm@12.30.1")).toBeUndefined();

      expect(
        extractDockerfileBunVersions(
          [
            "# comment FROM oven/bun:latest",
            "ARG BUN_VER=1.5.0",
            "FROM --platform=linux/amd64 oven/bun:${BUN_VER}-slim@sha256:abc123 AS base",
            "FROM docker.io/oven/bun:1.4.5-distroless@sha256:def456",
            "FROM oven/bun:latest",
            "FROM oven/bun:${UNRESOLVED_ARG}",
            "FROM oven/bun AS untagged",
            "FROM oven/bun@sha256:abc123",
            "FROM oven/bunny",
          ].join("\n"),
        ),
      ).toEqual([
        { raw: "1.5.0-slim", version: "1.5.0" },
        { raw: "1.4.5-distroless", version: "1.4.5" },
        { raw: "latest", version: undefined },
        { raw: "latest", version: undefined },
      ]);

      const cleanFiles = makeCleanRepoFiles("/bun-clean");
      cleanFiles["/bun-clean/package.json"] = manifest({
        name: "bun-clean",
        packageManager: "bun@1.5.0",
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      cleanFiles["/bun-clean/Dockerfile"] =
        "FROM oven/bun:1.5.0-slim@sha256:abc123\nRUN bun install --frozen-lockfile --production --ignore-scripts\n";
      // Another repository's checkout inside this one is not this one's to check.
      cleanFiles["/bun-clean/tasks/clone/.git"] = "gitdir: /elsewhere\n";
      cleanFiles["/bun-clean/tasks/clone/Dockerfile"] =
        "FROM oven/bun:latest\nRUN bun install\n";

      const badFiles = makeCleanRepoFiles("/host/bun-bad");
      badFiles["/host/bun-bad/.git"] = "gitdir: /elsewhere\n";
      // It sits directly inside another checkout, as a worktree or a submodule can.
      badFiles["/host/.git"] = "gitdir: /elsewhere\n";
      badFiles["/host/bun-bad/package.json"] = manifest({
        name: "bun-bad",
        packageManager: "bun@1.5.0",
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.4.5",
          "effect-config": "0.2.0",
        },
      });
      badFiles["/host/bun-bad/Dockerfile"] =
        "FROM oven/bun:1.4.5-debian@sha256:abc123\nFROM oven/bun:slim\nRUN bun install --frozen-lockfile --production --ignore-scripts\n";

      const missingPmFiles = makeCleanRepoFiles("/bun-missing-pm");
      missingPmFiles["/bun-missing-pm/package.json"] = manifest({
        name: "bun-missing-pm",
        packageManager: undefined,
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "effect-config": "0.2.0",
        },
      });
      missingPmFiles["/bun-missing-pm/bun.lock"] = "{}\n";

      const rangePmFiles = makeCleanRepoFiles("/bun-range-pm");
      rangePmFiles["/bun-range-pm/package.json"] = manifest({
        name: "bun-range-pm",
        packageManager: "bun@^1.5.0",
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "effect-config": "0.2.0",
        },
      });

      return Effect.gen(function* () {
        const cleanSummary = yield* inspectRepository("/bun-clean");
        expect(cleanSummary.errorCount).toBe(0);
        expect(cleanSummary.warnCount).toBe(0);

        const badSummary = yield* inspectRepository("/host/bun-bad");
        const badCodes = badSummary.findings.map((f) => f.code);
        expect(badCodes).toContain("bun-types-mismatch");
        expect(badCodes).toContain("bun-dockerfile-mismatch");
        expect(badCodes).toContain("bun-dockerfile-unpinned");

        const missingSummary = yield* inspectRepository("/bun-missing-pm");
        expect(missingSummary.findings.map((f) => f.code)).toContain(
          "bun-package-manager-missing",
        );

        const rangeSummary = yield* inspectRepository("/bun-range-pm");
        expect(rangeSummary.findings.map((f) => f.code)).toContain(
          "bun-package-manager-range",
        );
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...cleanFiles,
            ...badFiles,
            ...missingPmFiles,
            ...rangePmFiles,
          }),
        ),
      );
    },
  );

  it.effect(
    "recognizes bundled static toolchain from effect-config and single-pass oxlint --type-aware --type-check",
    () => {
      expect(
        hasCombinedTypeCheck("effect-tsgo oxlint --type-aware --type-check"),
      ).toBe(true);
      expect(
        hasCombinedTypeCheck("effect-tsgo oxlint --type-check --type-aware"),
      ).toBe(true);
      expect(
        hasCombinedTypeCheck(
          "effect-tsgo oxlint --type-aware && echo --type-check",
        ),
      ).toBe(false);
      expect(
        hasCombinedTypeCheck(
          "effect-tsgo --tsrs-lint oxlint --type-aware --type-check",
        ),
      ).toBe(true);

      const tsrsClean = makeCleanRepoFiles("/tsrs-clean");
      tsrsClean["/tsrs-clean/package.json"] = JSON.stringify({
        name: "tsrs-clean",
        packageManager: "bun@1.5.0",
        scripts: {
          prepare: "effect-tsgo patch --typescript --oxlint",
          typecheck: "effect-tsgo tsrs@7.1.0 --noEmit",
          lint: "effect-tsgo --tsrs-lint oxlint --type-aware",
          format: "bun fmt",
          "format:check": "bun fmt --check",
          check: "bun run typecheck && bun run lint",
        },
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      tsrsClean["/tsrs-clean/.github/workflows/ci.yml"] = [
        "name: CI",
        "on: [pull_request]",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bun run check && bun run format:check && bunx --no-install --bun effect-config audit && actionlint",
        "",
      ].join("\n");

      const bundledClean = makeCleanRepoFiles("/bundled-clean");
      bundledClean["/bundled-clean/package.json"] = JSON.stringify({
        name: "bundled-clean",
        packageManager: "bun@1.5.0",
        scripts: {
          prepare: "effect-tsgo patch --typescript --oxlint",
          check: "effect-tsgo oxlint --type-aware --type-check",
          format: "bun fmt",
          "format:check": "bun fmt --check",
        },
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      bundledClean["/bundled-clean/.github/workflows/ci.yml"] =
        tsrsClean["/tsrs-clean/.github/workflows/ci.yml"];

      const bundledMissing = makeCleanRepoFiles("/bundled-missing");
      delete bundledMissing["/bundled-missing/.oxlintrc.json"];
      delete bundledMissing["/bundled-missing/.vscode/settings.json"];
      bundledMissing["/bundled-missing/package.json"] = JSON.stringify({
        name: "bundled-missing",
        packageManager: "bun@1.5.0",
        scripts: {
          check: "bun test",
          "format:check": "bun fmt --check",
        },
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      bundledMissing["/bundled-missing/.github/workflows/ci.yml"] = [
        "name: CI",
        "on: [pull_request]",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bun test",
        "",
      ].join("\n");

      return Effect.gen(function* () {
        const cleanSummary = yield* inspectRepository("/bundled-clean");
        expect(cleanSummary.errorCount).toBe(0);
        expect(cleanSummary.warnCount).toBe(0);

        const tsrsSummary = yield* inspectRepository("/tsrs-clean");
        expect(tsrsSummary.errorCount).toBe(0);
        expect(tsrsSummary.warnCount).toBe(0);

        const missingSummary = yield* inspectRepository("/bundled-missing");
        const codes = missingSummary.findings.map((f) => f.code);
        expect(codes).toContain("oxlint-config-missing");
        expect(codes).toContain("scripts-missing-prepare-tsgo-patch");
        expect(codes).toContain("vscode-ts7-settings-missing");
        expect(codes).toContain("ci-missing-effect-tsgo-tsc");
        expect(codes).toContain("ci-missing-oxlint");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({ ...bundledClean, ...tsrsClean, ...bundledMissing }),
        ),
      );
    },
  );

  it.effect(
    "flags unhoisted @effect/tsgo extends in isolated workspaces and missing node_modules extends targets",
    () => {
      const wsBroken = makeCleanRepoFiles("/ws-broken");
      wsBroken["/ws-broken/package.json"] = JSON.stringify({
        name: "ws-broken",
        workspaces: ["packages/*"],
        packageManager: "bun@1.5.0",
        scripts: {
          prepare: "effect-tsgo patch --typescript --oxlint",
          check: "effect-tsgo oxlint --type-aware --type-check",
          format: "bun fmt",
          "format:check": "bun fmt --check",
        },
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      wsBroken["/ws-broken/.oxlintrc.json"] = JSON.stringify({
        extends: [
          "./node_modules/@effect/tsgo/oxlint-presets/recommended.json",
          "./node_modules/effect-config/oxlint/base.json",
        ],
      });
      wsBroken["/ws-broken/node_modules/effect-config/package.json"] =
        JSON.stringify({ name: "effect-config", version: "0.2.0" });
      wsBroken["/ws-broken/node_modules/effect-config/oxlint/base.json"] = "{}";

      const wsClean = makeCleanRepoFiles("/ws-clean");
      wsClean["/ws-clean/package.json"] = wsBroken["/ws-broken/package.json"];
      wsClean["/ws-clean/.oxlintrc.json"] = JSON.stringify({
        extends: ["./node_modules/effect-config/oxlint/base.json"],
      });
      wsClean["/ws-clean/node_modules/effect-config/package.json"] =
        JSON.stringify({ name: "effect-config", version: "0.2.0" });
      wsClean["/ws-clean/node_modules/effect-config/oxlint/base.json"] = "{}";

      const wsHoisted = makeCleanRepoFiles("/ws-hoisted");
      wsHoisted["/ws-hoisted/package.json"] =
        wsBroken["/ws-broken/package.json"];
      wsHoisted["/ws-hoisted/bunfig.toml"] = [
        "[run]",
        "bun = true",
        "",
        "[install]",
        'linker = "hoisted"',
        "minimumReleaseAge = 86400",
        "",
        "[fmt]",
        "printWidth = 80",
        "",
      ].join("\n");
      wsHoisted["/ws-hoisted/.oxlintrc.json"] =
        wsBroken["/ws-broken/.oxlintrc.json"];
      wsHoisted["/ws-hoisted/node_modules/effect-config/package.json"] =
        JSON.stringify({ name: "effect-config", version: "0.2.0" });
      wsHoisted["/ws-hoisted/node_modules/effect-config/oxlint/base.json"] =
        "{}";
      wsHoisted[
        "/ws-hoisted/node_modules/@effect/tsgo/oxlint-presets/recommended.json"
      ] = "{}";

      const wsPartialBare = makeCleanRepoFiles("/ws-partial-bare");
      wsPartialBare["/ws-partial-bare/package.json"] = JSON.stringify({
        name: "ws-partial-bare",
        workspaces: ["packages/*"],
        packageManager: "bun@1.5.0",
        scripts: {
          prepare: "effect-tsgo patch --typescript --oxlint",
          check: "effect-tsgo oxlint --type-aware --type-check",
          format: "bun fmt",
          "format:check": "bun fmt --check",
        },
        dependencies: { effect: "4.2.1" },
        devDependencies: {
          "@effect/tsgo": "0.77.1",
          "@types/bun": "1.5.0",
          "effect-config": "0.2.0",
        },
      });
      wsPartialBare["/ws-partial-bare/.oxlintrc.json"] = JSON.stringify({
        extends: ["./node_modules/effect-config/oxlint/base.json"],
      });

      const wsPartialSubcommand = makeCleanRepoFiles("/ws-partial-subcommand");
      wsPartialSubcommand["/ws-partial-subcommand/package.json"] =
        JSON.stringify({
          name: "ws-partial-subcommand",
          workspaces: ["packages/*"],
          packageManager: "bun@1.5.0",
          scripts: {
            prepare: "effect-config tsgo patch --typescript --oxlint",
            check: "effect-config tsgo oxlint --type-aware --type-check",
            format: "bun fmt",
            "format:check": "bun fmt --check",
          },
          dependencies: { effect: "4.2.1" },
          devDependencies: {
            "@effect/tsgo": "0.77.1",
            "@types/bun": "1.5.0",
            "effect-config": "0.2.0",
          },
        });
      wsPartialSubcommand["/ws-partial-subcommand/.oxlintrc.json"] =
        JSON.stringify({
          extends: ["./node_modules/effect-config/oxlint/base.json"],
        });

      const wsPartialCiBare = makeCleanRepoFiles("/ws-partial-ci-bare");
      wsPartialCiBare["/ws-partial-ci-bare/package.json"] =
        wsPartialSubcommand["/ws-partial-subcommand/package.json"];
      wsPartialCiBare["/ws-partial-ci-bare/.oxlintrc.json"] =
        wsPartialSubcommand["/ws-partial-subcommand/.oxlintrc.json"];
      wsPartialCiBare["/ws-partial-ci-bare/.github/workflows/ci.yml"] = [
        "name: CI",
        "on: [pull_request]",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bunx --bun effect-tsgo oxlint --type-aware --type-check && bun run format:check && bun audit && actionlint",
        "",
      ].join("\n");

      return Effect.gen(function* () {
        const broken = yield* inspectRepository("/ws-broken");
        const brokenCodes = broken.findings.map((f) => f.code);
        expect(brokenCodes).toContain("oxlint-isolated-tsgo-extends");
        expect(brokenCodes).toContain("oxlint-extends-missing-target");

        const clean = yield* inspectRepository("/ws-clean");
        expect(clean.errorCount).toBe(0);
        expect(clean.warnCount).toBe(0);

        const hoisted = yield* inspectRepository("/ws-hoisted");
        expect(hoisted.errorCount).toBe(0);
        expect(hoisted.warnCount).toBe(0);

        const partialBare = yield* inspectRepository("/ws-partial-bare");
        expect(partialBare.findings.map((f) => f.code)).toContain(
          "workspace-partial-bundled-toolchain",
        );

        const partialSubcommand = yield* inspectRepository(
          "/ws-partial-subcommand",
        );
        expect(partialSubcommand.errorCount).toBe(0);
        expect(partialSubcommand.warnCount).toBe(0);

        const partialCiBare = yield* inspectRepository("/ws-partial-ci-bare");
        expect(partialCiBare.findings.map((f) => f.code)).toContain(
          "workspace-partial-bundled-toolchain",
        );
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...wsBroken,
            ...wsClean,
            ...wsHoisted,
            ...wsPartialBare,
            ...wsPartialSubcommand,
            ...wsPartialCiBare,
          }),
        ),
      );
    },
  );

  const RUST_CODE = "ci-self-hosted-rust-build";
  /** Inspects a clean repository that also holds these files. */
  const inspectWith = (files: Readonly<Record<string, string>>) => {
    const all = makeCleanRepoFiles("/repo");
    for (const [file, text] of Object.entries(files)) {
      all[`/repo/${file}`] = text;
    }
    return inspectRepository("/repo").pipe(
      Effect.provideService(DoctorFileSystem, makeMemoryFs(all)),
    );
  };
  const withScripts = (scripts: Readonly<Record<string, string>>) =>
    (makeCleanRepoFiles("/repo")["/repo/package.json"] ?? "").replace(
      '"scripts":{',
      `"scripts":{${JSON.stringify(scripts).slice(1, -1)},`,
    );
  const RUST = ".github/workflows/rust.yml";
  const job = (runsOn: string, ...steps: ReadonlyArray<string>) =>
    [
      "on: push",
      "jobs:",
      "  build:",
      `    runs-on: ${runsOn}`,
      "    steps:",
      ...steps.map((step) => step.replace(/^/gmu, "      ")),
    ].join("\n");
  const SELF_HOSTED = "${{ vars.CI_RUNNER || 'ubuntu-latest' }}";
  const run = (script: string) => job(SELF_HOSTED, `- run: ${script}`);
  const SHARED = "MaxFabian25/effect-config/.github/workflows";
  const PULL_REQUEST_COMMANDS = [
    "pull-request-first-command",
    "pull-request-command",
    "pull-request-test-command",
  ];
  const setupAction = [
    "inputs:",
    "  rust:",
    "    default: 'true'",
    "runs:",
    "  using: composite",
    "  steps:",
    "    - if: inputs.rust == 'true' && runner.environment == 'self-hosted'",
    "      shell: bash",
    "      run: rustup toolchain install stable",
  ].join("\n");
  const SETUP = ".github/actions/setup/action.yml";

  /** A workspace whose root takes `effect` and `oxlint` from its catalogs. */
  const withCatalogs = (effect: string) =>
    (makeCleanRepoFiles("/repo")["/repo/package.json"] ?? "")
      .replace('"effect":"4.2.0"', '"effect":"catalog:"')
      .replace('"oxlint":"1.95.0"', '"oxlint":"catalog:lint"')
      .replace(
        "{",
        `{"workspaces":{"packages":["packages/*"],"catalog":{"effect":"${effect}","@types/bun":"1.4.5"},"catalogs":{"lint":{"oxlint":"1.95.0"}}},`,
      );
  const withWorkspaces = (...workspaces: ReadonlyArray<string>) =>
    manifest({ workspaces: { packages: workspaces } });
  const LOOSE = '{ "dependencies": { "effect": "^4.2.0" } }';
  const OXLINT_BASE = "./node_modules/effect-config/oxlint/base.json";
  const IMPORT_VITE = 'export const load = () => import("vite");\n';

  it.effect.each<
    readonly [
      name: string,
      files: Readonly<Record<string, string>>,
      expected: ReadonlyArray<string>,
    ]
  >([
    [
      "a Vite import after a regular expression with a quote",
      {
        "src/a.ts": `export const quote = (s: string) => s.replace(/"/g, "&quot;");\n${IMPORT_VITE}`,
      },
      ["vite-import-outside-entry src/a.ts"],
    ],
    [
      "a Vite import after an apostrophe in JSX",
      { "src/a.tsx": `export const A = () => <p>don't</p>;\n${IMPORT_VITE}` },
      ["vite-import-outside-entry src/a.tsx"],
    ],
    [
      "files in folders with a dot in their names",
      {
        "deploy/v1.2/Dockerfile": "FROM oven/bun:1.4.4",
        "src/api/v1.2/a.ts": IMPORT_VITE,
        "src/next.js/a.ts": IMPORT_VITE,
        "tests/v1.2/a.test.mjs": "export {};",
      },
      [
        "bun-dockerfile-mismatch deploy/v1.2/Dockerfile",
        "untyped-js-tests tests/v1.2/a.test.mjs",
        "vite-import-outside-entry src/api/v1.2/a.ts",
        "vite-import-outside-entry src/next.js/a.ts",
      ],
    ],
    [
      "rules that `allow` turns off",
      {
        ".oxlintrc.json": JSON.stringify({
          extends: [OXLINT_BASE],
          rules: { "effecttsgo/unstable-api-usage": "allow" },
          overrides: [{ files: ["src/a.ts"], rules: { eqeqeq: ["allow"] } }],
        }),
      },
      [
        "oxlint-disabled-unstable-api .oxlintrc.json",
        "oxlint-grandfathering-override .oxlintrc.json",
      ],
    ],
    [
      "an override without rules",
      {
        ".oxlintrc.json": JSON.stringify({
          extends: [OXLINT_BASE],
          overrides: [{ files: ["tests/**"], globals: { Bun: "readonly" } }],
        }),
      },
      [],
    ],
    [
      "CI steps in comments",
      {
        ".github/workflows/ci.yml": job(
          "ubuntu-latest",
          "- run: bun run check",
          "# - run: bun fmt --check\n# - run: bun audit\n# - run: actionlint",
        ),
      },
      [
        "ci-missing-format-check .github/workflows",
        "ci-missing-bun-audit .github/workflows",
        "ci-missing-actionlint .github/workflows",
      ],
    ],
    [
      "comments about a production install",
      {
        Dockerfile:
          "FROM oven/bun:1.4.5\n# bun install --production would run prepare.\nRUN bun install --production \\\n  # so it gets a flag\n  --ignore-scripts\n",
      },
      [],
    ],
    [
      "exact versions in catalogs",
      {
        "package.json": withCatalogs("4.2.0"),
        "packages/a/package.json":
          '{ "devDependencies": { "effect": "catalog:", "@types/bun": "catalog:" } }',
      },
      [],
    ],
    [
      "ranges in catalogs and a version that no catalog has",
      {
        "package.json": withCatalogs("^4.2.0"),
        "packages/a/package.json":
          '{ "devDependencies": { "oxlint": "catalog:none" } }',
      },
      [
        "effect-pin-range package.json",
        "lint-pin-range packages/a/package.json",
      ],
    ],
    [
      "a lint tool's range in one package of a workspace",
      {
        "package.json": withCatalogs("4.2.0"),
        "packages/a/package.json":
          '{ "devDependencies": { "oxlint": "^1.95.0" } }',
      },
      ["lint-pin-range packages/a/package.json"],
    ],
    [
      "each package once that a pattern of `workspaces` names",
      {
        "package.json": withWorkspaces(
          "packages/**",
          "./packages/a/",
          "apps/*/web",
          "crates/*",
          "../shared",
          ".",
          "!packages/old",
          "!packages/gone/**",
        ),
        "packages/package.json": LOOSE,
        "packages/gone/package.json": LOOSE,
        "packages/a/package.json": LOOSE,
        "packages/a/dist/package.json": LOOSE,
        "packages/a/node_modules/b/package.json": LOOSE,
        "packages/deep/er/package.json": LOOSE,
        "packages/old/package.json": LOOSE,
        "apps/shop/web/package.json": LOOSE,
        "apps/shop/api/package.json": LOOSE,
        "apps/web/package.json": LOOSE,
        "crates/native/package.json": LOOSE,
        "../shared/package.json": LOOSE,
        "other/package.json": LOOSE,
      },
      [
        "effect-pin-range ../shared/package.json",
        "effect-pin-range apps/shop/web/package.json",
        "effect-pin-range crates/native/package.json",
        "effect-pin-range packages/package.json",
        "effect-pin-range packages/a/package.json",
        "effect-pin-range packages/deep/er/package.json",
      ],
    ],
    [
      "a package called coverage and one in a hidden folder that a pattern names",
      {
        "package.json": withWorkspaces("packages/*", ".tools/*"),
        "packages/coverage/package.json": LOOSE,
        "packages/.cache/package.json": LOOSE,
        ".tools/a/package.json": LOOSE,
      },
      [
        "effect-pin-range .tools/a/package.json",
        "effect-pin-range packages/coverage/package.json",
      ],
    ],
    [
      "the packages and the catalogs of pnpm-workspace.yaml",
      {
        "pnpm-workspace.yaml":
          "packages:\n  - 'packages/*'\n  - '!packages/old'\ncatalog:\n  effect: 4.2.0\ncatalogs:\n  lint:\n    oxlint: ^1.95.0\n",
        "packages/a/package.json": LOOSE,
        "packages/b/package.json":
          '{ "dependencies": { "effect": "catalog:", "oxlint": "catalog:lint" } }',
        "packages/old/package.json": LOOSE,
      },
      [
        "effect-pin-range packages/a/package.json",
        "lint-pin-range packages/b/package.json",
      ],
    ],
    [
      "the catalog `default` of pnpm under its short name",
      {
        "pnpm-workspace.yaml":
          "packages: ['packages/*']\ncatalogs:\n  default:\n    effect: 4.2.0\n",
        "packages/a/package.json":
          '{ "dependencies": { "effect": "catalog:" } }',
      },
      [],
    ],
    [
      "the main catalog of pnpm under the name `default`",
      {
        "pnpm-workspace.yaml":
          "packages: ['packages/*']\ncatalog:\n  effect: 4.2.0\n",
        "packages/a/package.json":
          '{ "dependencies": { "effect": "catalog:default" } }',
      },
      [],
    ],
    [
      "a pnpm-workspace.yaml that can't be parsed",
      { "pnpm-workspace.yaml": "packages: [a\n" },
      ["pnpm-workspace-invalid pnpm-workspace.yaml"],
    ],
    [
      "packages whose package.json can't be parsed or is no object",
      {
        "package.json": withWorkspaces("packages/*"),
        "packages/a/package.json": '{ "name": ',
        "packages/b/package.json": "[]",
        "packages/c/package.json": LOOSE,
      },
      [
        "package-json-invalid packages/a/package.json",
        "package-json-invalid packages/b/package.json",
        "effect-pin-range packages/c/package.json",
      ],
    ],
  ])("inspects %s", ([, files, expected]) =>
    Effect.gen(function* () {
      const { findings } = yield* inspectWith(files);
      expect(findings.map(({ code, file }) => `${code} ${file}`)).toEqual(
        expected,
      );
    }),
  );

  it.effect("follows linked folders", () =>
    Effect.gen(function* () {
      using sandbox = new Sandbox({
        "package.json": '{ "packageManager": "bun@1.4.5" }',
        "shared/a.ts": IMPORT_VITE,
        "shared/a.test.mjs": "export {};",
        "shared/Dockerfile": "FROM oven/bun:1.4.4",
        "src/b.ts": "export {};",
        "tests/b.ts": "export {};",
      });
      for (const link of ["src/linked", "tests/linked"]) {
        expect(sandbox.run(["ln", "-s", "../shared", link]).exitCode).toBe(0);
      }
      expect(sandbox.run(["ln", "-s", "shared", "linked"]).exitCode).toBe(0);
      const { findings } = yield* inspectRepository(sandbox.root);
      expect(findings.map(({ file }) => file)).toEqual(
        expect.arrayContaining([
          "linked/Dockerfile",
          "src/linked/a.ts",
          "tests/linked/a.test.mjs",
        ]),
      );
    }).pipe(Effect.provide(DoctorFileSystem.live)),
  );

  it.effect("finds a linked package of a workspace", () =>
    Effect.gen(function* () {
      using sandbox = new Sandbox({
        "package.json": withWorkspaces("packages/*", "deep/**"),
        "elsewhere/a/package.json": LOOSE,
        "packages/b/package.json": LOOSE,
        "deep/c/package.json": LOOSE,
      });
      sandbox.run(["ln", "-s", "../elsewhere/a", "packages/a"]);
      // A link that leads back to a folder above it ends no search.
      sandbox.run(["ln", "-s", "..", "deep/up"]);
      sandbox.run(["ln", "-s", "../elsewhere/a", "deep/a"]);
      const { findings } = yield* inspectRepository(sandbox.root);
      expect(
        findings.flatMap(({ code, file }) =>
          code === "effect-pin-range" ? [file] : [],
        ),
      ).toEqual([
        "deep/a/package.json",
        "deep/c/package.json",
        "packages/a/package.json",
        "packages/b/package.json",
      ]);
    }).pipe(Effect.provide(DoctorFileSystem.live)),
  );

  const CI_CHECKS = ["ci-missing-effect-tsgo-tsc", "ci-missing-oxlint"];
  const REST = "- run: bun fmt --check && bun audit && actionlint";
  it.effect.each<readonly [step: string, isFollowed: boolean]>([
    ["- run: bun check", true],
    ["- run: bun --silent check", true],
    ["- run: bun run --silent check", true],
    ["- run: bun run check", true],
    ["- run: npm run-script check", true],
    ["- run: npm run check --if-present", true],
    ["- run: npm test", true],
    ["- run: pnpm check", true],
    ["- run: pnpm -w run check", true],
    ["- run: yarn check", true],
    ["- run: yarn run check", true],
    ['- run: bash -c "bun check"', true],
    ["- run: npm exec -- bun check", true],
    ["- run: |\n    set -e\n    bun \\\n      check", true],
    ["- run: (bun check)", true],
    ["- run: >-\n    bun run\n    check", true],
    ["- run: npm run check --prefix ./", true],
    ["- run: bun run --no-script check", true],
    // Bun's own test runner, not the script `test`.
    ["- run: bun test", false],
    ["- run: bun prune", false],
    // Bun's own checker, not the script `check`.
    ["- run: bun check --no-script", false],
    ["- run: bun --no-script check", false],
    ["- run: bun lint --no-script", false],
    ["- run: bun compile", true],
    ["- run: bun compile --no-script", false],
    ["- run: bun build", false],
    // Unknown to npm without `run`.
    ["- run: npm check", false],
    ["- run: bun chec", false],
    // The scripts of other packages.
    ["- run: bun --filter web check", false],
    ["- run: bun run --cwd apps/web check", false],
    ["- run: npm run check --workspace web", false],
    ["- run: yarn workspace web check", false],
    ["- name: bun check\n  run: echo ok", false],
    ["- run: ./setup-bun check", false],
  ])("follows the script of the step %j: %s", ([step, isFollowed]) =>
    Effect.gen(function* () {
      const { findings } = yield* inspectWith({
        "package.json": withScripts({
          test: "bun run check",
          build: "bun run check",
          prune: "bun run check",
          compile: "bun run check",
        }),
        ".github/workflows/ci.yml": job("ubuntu-latest", step, REST),
      });
      expect(findings.map(({ code }) => code)).toEqual(
        isFollowed ? [] : CI_CHECKS,
      );
    }),
  );

  it.effect.each<readonly [folder: string, isFollowed: boolean]>([
    ["web", true],
    ["./web/", true],
    ["api", false],
  ])(
    "follows --prefix %s from the workflows of the folder above web: %s",
    ([folder, isFollowed]) =>
      Effect.gen(function* () {
        const files = Object.fromEntries(
          Object.entries(makeCleanRepoFiles("/top/web")).filter(
            ([file]) => !/\/\.git(?:hub)?\//u.test(file),
          ),
        );
        files["/top/.git/HEAD"] = "ref: refs/heads/main\n";
        files["/top/.github/workflows/ci.yml"] = job(
          "ubuntu-latest",
          `- run: npm run check --prefix ${folder}`,
          REST,
        );
        const { findings } = yield* inspectRepository("/top/web").pipe(
          Effect.provideService(DoctorFileSystem, makeMemoryFs(files)),
        );
        expect(
          findings.flatMap(({ code }) =>
            CI_CHECKS.includes(code) ? [code] : [],
          ),
        ).toEqual(isFollowed ? [] : CI_CHECKS);
      }),
  );

  test.each([
    "https://github.com/o/r.git",
    "git@github.com:o/r.git",
    "ssh://git@github.com/o/r.git",
    "ssh://git@github.com:22/o/r",
    "git+ssh://git@github.com/o/r.git",
    "github:o/r",
    "o/r",
  ])("reads the repository address %s", (address) => {
    const expected = { host: "github.com", owner: "o", repo: "r" };
    expect(parseGitHubRepositoryUrl(address)).toEqual(expected);
  });

  test.each(["", "gitlab:o/r", "../r", "/srv/o/r", "r"])(
    "reads no repository from the address '%s'",
    (address) => {
      expect(parseGitHubRepositoryUrl(address)).toBeUndefined();
    },
  );

  const ORIGIN = '[remote "origin"]\n\turl = git@github.com:origin/r.git\n';
  it.effect.each<
    readonly [
      name: string,
      repository: string | undefined,
      files: Readonly<Record<string, string>>,
      owner: string,
    ]
  >([
    ["the short form", "github:short/r", { ".git/config": ORIGIN }, "short"],
    [
      "Git where package.json names another host",
      "gitlab:other/r",
      { ".git/config": ORIGIN },
      "origin",
    ],
    [
      "Git in a worktree",
      undefined,
      {
        ".git": "gitdir: /main/.git/worktrees/repo\n",
        "../main/.git/worktrees/repo/commondir": "../..\n",
        "../main/.git/config": ORIGIN,
      },
      "origin",
    ],
    [
      "Git in a submodule",
      undefined,
      {
        ".git": "gitdir: ../main/.git/modules/repo\n",
        "../main/.git/modules/repo/config": ORIGIN,
      },
      "origin",
    ],
  ])("audits the repository from %s", ([, repository, files, owner]) =>
    Effect.gen(function* () {
      const audited: Array<GitHubRepoRef> = [];
      const all = makeCleanRepoFiles("/repo");
      all["/repo/package.json"] = JSON.stringify({ name: "app", repository });
      for (const [file, text] of Object.entries(files)) {
        all[`/repo/${file}`] = text;
      }
      yield* inspectRepository("/repo", { github: true }).pipe(
        Effect.provideService(DoctorFileSystem, makeMemoryFs(all)),
        Effect.provideService(
          DoctorGitHub,
          DoctorGitHub.of({
            inspectDefaultBranchProtection: (target) => {
              audited.push(target);
              return Effect.succeed({
                defaultBranch: "main",
                hasProtectionOrRuleset: false,
                requiresPullRequest: false,
                requiredStatusChecks: [],
              });
            },
          }),
        ),
      );
      expect(audited).toEqual([{ host: "github.com", owner, repo: "r" }]);
    }),
  );

  it.effect.each<
    readonly [
      name: string,
      files: Readonly<Record<string, string>>,
      said: ReadonlyArray<string>,
    ]
  >([
    [
      "cargo",
      { [RUST]: run("cargo test --locked") },
      ["Job `build`", "`vars.CI_RUNNER`", "`cargo test`", "ubuntu-latest"],
    ],
    [
      "rustup",
      { [RUST]: job("agent", "- run: rustup show") },
      ["(`agent`)", "`rustup show`"],
    ],
    [
      "a Rust action",
      { [RUST]: job("[self-hosted, linux]", "- uses: Swatinem/rust-cache@v2") },
      ["(`self-hosted`)", "`Swatinem/rust-cache`"],
    ],
    [
      "the toolchain action",
      { [RUST]: job("{ labels: [box] }", "- uses: dtolnay/rust-toolchain@v1") },
      ["(`box`)", "`dtolnay/rust-toolchain`"],
    ],
    [
      "the other toolchain action",
      {
        [RUST]: job(
          '${{ fromJSON(format(\'["self-hosted", "{0}"]\', github.job)) }}',
          "- uses: actions-rust-lang/setup-rust-toolchain@v1",
        ),
      },
      ["(`self-hosted`)", "`actions-rust-lang/setup-rust-toolchain`"],
    ],
    [
      "the installer",
      { [RUST]: run("curl -sSf https://sh.rustup.rs | sh -s -- -y") },
      ["the Rust installer"],
    ],
    [
      "a package",
      { [RUST]: run("sudo apt-get install -y gcc cargo") },
      ["`apt-get install cargo`"],
    ],
    [
      "a package with a full upgrade",
      { [RUST]: run("sudo pacman -Syu --noconfirm rust") },
      ["`pacman -Syu rust`"],
    ],
    [
      "a command inside others",
      {
        [RUST]: run(
          '|\n    if ! v=$(cd crates && RUSTFLAGS=-Dwarnings timeout 5m \\\n    "$HOME/.cargo/bin/cargo" build 2>&1); then exit 1; fi',
        ),
      },
      ["`cargo build`"],
    ],
    [
      "bash -c",
      { [RUST]: run("bash -euo pipefail -c 'cd x && cargo build'") },
      ["`cargo build`"],
    ],
    [
      "a script of package.json",
      {
        [RUST]: run("bun run verify"),
        "package.json": withScripts({
          verify: "bun run check && bun run native",
          native: "cargo build --release",
        }),
      },
      [
        "`cargo build` through script `native` in package.json, script `verify` in package.json",
      ],
    ],
    [
      "a script that the install starts",
      {
        [RUST]: run("bun install --frozen-lockfile"),
        "package.json": withScripts({ postinstall: "cargo build" }),
      },
      ["script `postinstall`"],
    ],
    [
      "a script of the step's folder",
      {
        [RUST]: job(
          SELF_HOSTED,
          "- working-directory: apps/native\n  run: npm test",
        ),
        "apps/native/package.json": '{ "scripts": { "test": "cargo test" } }',
      },
      ["script `test` in apps/native/package.json"],
    ],
    [
      "a composite action",
      {
        [RUST]: job(SELF_HOSTED, "- uses: ./.github/actions/setup"),
        [SETUP]: setupAction,
      },
      ["`rustup toolchain` through the action ./.github/actions/setup"],
    ],
    [
      "a composite action that gets true",
      {
        [RUST]: job(
          SELF_HOSTED,
          "- uses: ./.github/actions/setup\n  with: { rust: true }",
        ),
        [SETUP]: setupAction.replace("default: 'true'", "default: ''"),
      },
      ["`rustup toolchain`"],
    ],
    [
      "a workflow that gets its runner from a caller",
      {
        [RUST]:
          "on: push\njobs:\n  build:\n    uses: ./.github/workflows/called.yml\n    with: { runner: agent }",
        ".github/workflows/called.yml":
          "on:\n  workflow_call:\n    inputs:\n      runner: { type: string, default: ubuntu-latest }\njobs:\n  inner:\n    runs-on: ${{ inputs.runner }}\n    steps:\n      - run: cargo test",
      },
      ["Job `build`", "(`agent`)", "job `inner` of called.yml"],
    ],
    [
      "a command for a shared workflow",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/run-tests.yml@main\n    with: { test-command: cargo test }`,
      },
      ["`vars.CI_RUNNER`", "`cargo test`"],
    ],
    [
      "a check that a shared workflow runs",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main`,
        ".effect-checks.json":
          '{ "checks": [{ "name": "rust", "paths": ["crates/**"], "run": "cargo test" }] }',
      },
      ["`cargo test` through check `rust` in .effect-checks.json"],
    ],
    [
      "a command beside the tests that a shared workflow runs",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main`,
        ".effect-tests.json":
          '{ "files": ["tests/*.ts"], "run": "bun test", "also": { "rust": "cargo test" } }',
      },
      ["`cargo test` through .effect-tests.json"],
    ],
    ...["run", "select", "inputs", "anyProcessor"].map(
      (key): [string, Record<string, string>, ReadonlyArray<string>] => [
        `the command "${key}" of the tests`,
        {
          [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main`,
          ".effect-tests.json": JSON.stringify({
            files: ["tests/*.ts"],
            run: "bun test",
            [key]: "cargo test",
          }),
        },
        ["`cargo test` through .effect-tests.json"],
      ],
    ),
    [
      "the last command of a pull request",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main\n    with: { pull-request-command: cargo test }`,
      },
      ["`vars.CI_RUNNER`", "`cargo test`"],
    ],
    ...PULL_REQUEST_COMMANDS.map(
      (input): [string, Record<string, string>, ReadonlyArray<string>] => [
        `${input} on a runner of its own for pull requests`,
        {
          [RUST]: `on: pull_request\njobs:\n  build:\n    uses: ${SHARED}/effect-verify-pairs.yml@main\n    with: { runs-on: agent, main-runs-on: ubuntu-latest, ${input}: cargo test }`,
        },
        ["(`agent`)", "`cargo test`"],
      ],
    ),
    [
      "a runner of its own on main",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main\n    with: { runs-on: ubuntu-latest, main-runs-on: agent, check-command: cargo check }`,
      },
      ["(`agent`)", "`cargo check`"],
    ],
    ...[
      "after-tests-command: cargo test",
      "after-tests-command: bun run check, after-tests-setup-command: cargo test",
    ].map((given): [string, Record<string, string>, ReadonlyArray<string>] => [
      `${given} on a runner of its own on main`,
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/effect-verify.yml@main\n    with: { runs-on: ubuntu-latest, main-runs-on: agent, ${given} }`,
      },
      ["(`agent`)", "`cargo test`"],
    ]),
    [
      "one row of a matrix",
      {
        [RUST]:
          "on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        include:\n          - { os: ubuntu-latest }\n          - { os: agent }\n    runs-on: ${{ matrix.os }}\n    steps:\n      - run: cargo test",
      },
      ["(`agent`)"],
    ],
  ])("reports Rust on a self-hosted runner: %s", ([, files, said]) =>
    Effect.gen(function* () {
      const { findings } = yield* inspectWith(files);
      const rust = findings.filter(({ code }) => code === RUST_CODE);
      expect(rust).toHaveLength(1);
      expect(rust[0]).toMatchObject({ severity: "error", file: RUST });
      for (const text of said) expect(rust[0]?.message).toContain(text);
    }),
  );

  it.effect.each<
    readonly [name: string, files: Readonly<Record<string, string>>]
  >([
    ...["ubuntu-latest", "macos-15", "windows-latest", "ubuntu-24.04-arm"].map(
      (label) =>
        [
          `a release on ${label}`,
          {
            [RUST]: job(
              label,
              "- uses: Swatinem/rust-cache@v2",
              "- run: cargo build --release",
            ),
          },
        ] as const,
    ),
    ...PULL_REQUEST_COMMANDS.map(
      (input) =>
        [
          `${input} on GitHub's runner, and a runner of its own on main`,
          {
            [RUST]: `on: [pull_request, push]\njobs:\n  build:\n    uses: ${SHARED}/effect-verify-pairs.yml@main\n    with: { runs-on: ubuntu-latest, main-runs-on: agent, ${input}: cargo test }`,
          },
        ] as const,
    ),
    [
      "a larger runner of GitHub and a rented one",
      {
        [RUST]: job("github-ubuntu-24.04-x86_64-4", "- run: cargo test"),
        ".github/workflows/rented.yml": job(
          "depot-ubuntu-24.04",
          "- run: cargo test",
        ),
      },
    ],
    [
      "a Cargo.toml for builds by hand",
      {
        [RUST]: run("bun run test"),
        "Cargo.toml": "[workspace]",
        "rust-toolchain.toml": "[toolchain]",
        "package.json": withScripts({
          test: "bun test",
          "build:native": "cargo build --release",
        }),
      },
    ],
    [
      "words that start nothing",
      {
        [RUST]: job(
          SELF_HOSTED,
          "- uses: actions/cache@v4\n  with: { path: ~/.cargo, key: cargo }",
          [
            "- env: { CARGO_INCREMENTAL: 0 }",
            "  run: |",
            "    # cargo test runs by hand",
            '    echo "Run cargo build; cargo test" >> cargo',
            "    if command -v cargo; then cargo --version 2>&1; fi",
            "    rustc --version --verbose; rustup self uninstall -y; cargo clean",
            "    rm -rf $HOME/.cargo/bin/cargo && git diff --exit-code -- Cargo.lock",
            '    case "$1" in',
            "      cargo|rustc) echo no ;;",
            "    esac",
            "    tools=(cargo rustc)",
            "    pacman -Ss rust",
            "    cat <<'EOF'",
            "    cargo build",
            "    EOF",
            '    body="$(cat <<EOF',
            "    it's cargo",
            "    cargo test",
            "    EOF",
            '    )"',
          ].join("\n"),
          "- shell: python\n  run: |\n    cargo = 1",
        ),
      },
    ],
    [
      "steps that never run there",
      {
        [RUST]: job(
          SELF_HOSTED,
          "- if: false\n  run: cargo test",
          "- if: runner.environment == 'github-hosted'\n  run: cargo test",
          "- uses: ./.github/actions/setup\n  with: { rust: false }",
        ),
        [SETUP]: setupAction,
      },
    ],
    [
      "rows of a matrix that keep Rust on GitHub's runners",
      {
        [RUST]:
          "on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, agent]\n        include:\n          - { os: ubuntu-latest, rust: true }\n    runs-on: ${{ matrix.os }}\n    steps:\n      - if: matrix.rust\n        run: cargo test\n      - if: matrix.os == 'ubuntu-latest'\n        run: cargo test",
      },
    ],
    [
      "a script of another folder",
      {
        [RUST]: job(
          SELF_HOSTED,
          "- working-directory: apps/web\n  run: bun run build",
          "- run: (cd apps/web && bun run build) && bun run --filter web build",
          '- run: cd "$OTHER" && bun run build',
        ),
        "package.json": withScripts({ build: "cargo build" }),
        "apps/web/package.json": '{ "scripts": { "build": "bun build a.ts" } }',
      },
    ],
    [
      "a shared workflow on GitHub's runners",
      {
        [RUST]: `on: push\njobs:\n  build:\n    uses: ${SHARED}/run-tests.yml@main\n    with: { runs-on: ubuntu-latest, test-command: cargo test }`,
      },
    ],
    [
      "a setup after the tests in the row of a matrix that leaves its check out",
      {
        [RUST]: `on: push\njobs:\n  build:\n    strategy:\n      matrix:\n        include:\n          - { os: ubuntu-latest, check: bun run check }\n          - { os: agent, check: "" }\n    uses: ${SHARED}/effect-verify.yml@main\n    with:\n      runs-on: \${{ matrix.os }}\n      after-tests-setup-command: cargo test\n      after-tests-command: \${{ matrix.check }}`,
      },
    ],
    [
      "a workflow whose callers name GitHub's runners",
      {
        [RUST]:
          "on: push\njobs:\n  build:\n    uses: ./.github/workflows/called.yml\n    with: { runner: ubuntu-latest }",
        ".github/workflows/called.yml":
          "on:\n  workflow_call:\n    inputs:\n      runner: { type: string, default: agent }\njobs:\n  inner:\n    runs-on: ${{ inputs.runner }}\n    steps:\n      - run: cargo test",
      },
    ],
  ])("passes %s", ([, files]) =>
    Effect.gen(function* () {
      const { errorCount, findings } = yield* inspectWith(files);
      expect(findings).toEqual([]);
      expect(errorCount).toBe(0);
    }),
  );

  /** A repository whose scripts and checks use Rust, and what a step on its own runner finds. */
  const findRust = (files: Readonly<Record<string, string>>) =>
    Effect.map(inspectWith(files), ({ findings }) =>
      findings
        .filter(({ code }) => code === RUST_CODE)
        .map(({ message }) => message),
    );
  const step = (script: string, shell = "bash") =>
    job(SELF_HOSTED, `- shell: ${shell}\n  run: ${JSON.stringify(script)}`);
  const nativeScripts = {
    "package.json": withScripts({
      "build:web": "bun build src/index.ts",
      deploy: "cargo build",
      native: "cargo build",
      postinstall: "cargo build",
      prenative: "echo start",
      after: "echo start",
      postafter: "cargo build",
      pretool: "cargo build",
      tool: "echo done",
      test: "cargo test",
      version: "cargo build",
    }),
    "apps/web/package.json": '{ "scripts": { "native": "echo web" } }',
    ".effect-checks.json":
      '{ "checks": [{ "name": "rust", "paths": ["crates/**"], "run": "cargo test" }] }',
  };

  it.effect.each([
    "if cargo check; then echo ok; fi",
    "if ! (cargo check); then echo ok; fi",
    'cargo test; case "$status" in 0) echo ok ;; esac',
    'case "$1" in\n  # The default\n  a | b) echo a ;;\n  *) cargo test ;;\nesac',
    'case "$1" in a) echo a ;; esac; cargo test',
    'if [[ "$1" == a* && -n $2 ]]; then cargo test; fi',
    "(( n > 0 )) && cargo test",
    "files=($(cargo metadata))",
    "echo ${X:-$(cargo metadata)}",
    'echo "${X:-it\'s}"; cargo test',
    "echo `cargo metadata`",
    'out=$(\n  cat <<"EOF" # note\n)\nEOF\n)\ncargo test',
    "env -u RUSTFLAGS cargo test",
    "sudo -u builder cargo build",
    "cargo +nightly test version",
    "docker run --rm -v $PWD:/app -w /app rust:1.85 cargo test",
    'docker run --rm rust:1.85 bash -c "cargo test"',
    "bash -o pipefail -c 'cargo test'",
    "eval 'cargo test'",
    "bun --env-file .env.ci run native",
    "bun run tool",
    "bun --cwd=apps run --cwd . native",
    "npm --prefix . test",
    "mise exec rust -- cargo test",
    "brew install -q rust",
    "cd apps/web && cd ../.. && bun run native",
    "npm t",
    "yarn",
    "(cd apps/web && echo ok) && bun run native",
    "bunx --no-install effect-config checks",
    "bun run after",
    "forbidden=($'\\'' $'\"' $'\\n')\ncargo test",
    "docker run --rm rust:1.85 bash -ceu 'cargo test'",
    "bash -ceuo pipefail 'cargo test'",
    "sh -c -e 'cargo test'",
    "function build { cargo build; }; build",
    "pnpm exec cargo test",
    "npm exec -p @scope/tools -- cargo test",
    "npm exec --package @scope/tools -- cargo test",
    "bun --bun x --no-install effect-config checks",
    "bun --no-env-file --env-file .env.ci x cargo test",
    "pnpm --filter native exec cargo test",
    "pnpm -w dlx cargo test",
    "bash +o posix -c -- 'cargo test'",
    'cmd /c "echo ok & cargo test"',
    'pwsh -c "$out = cargo test"',
    'pwsh -NoProfile -Command "cargo test"',
    "npm run native --ignore-scripts",
  ])("finds Rust in the script %j", (script) =>
    Effect.gen(function* () {
      const files = { ...nativeScripts, [RUST]: step(script) };
      expect(yield* findRust(files)).toHaveLength(1);
    }),
  );

  it.effect.each([
    'if [[ "$tool" =~ ^(cargo|rustc)$ ]]; then echo skipped; fi',
    'if [[ "$1" == @(cargo|rustc) ]]; then echo no; fi',
    "rm -rf !(cargo) @(cargo|rustc)",
    "cargo=0; if (( cargo > 0 )); then echo ok; fi",
    'case "$1" in (cargo|rustc) echo no ;; (*) echo ok ;; esac',
    'msg=$(case "$1" in cargo) echo no ;; bun) echo yes ;; esac)',
    'case "$1" in\n  cargo |\n  rustc) echo no ;;\nesac',
    "out=$(\n  cat <<'EOF' # template\n)\ncargo build\nEOF\n)",
    'body="$(cat <<EOF\n)\ncargo test\nEOF\n)"; echo ok',
    "if command -pv cargo || command -p -v cargo; then echo found; fi",
    "env -u RUSTC -u CARGO bun test",
    "docker run --rm alpine echo cargo",
    "docker run --rm --name cargo oven/bun:1.5.0 bun test",
    "docker run --rm oven/bun:1.5.0 bun run native",
    "cargo +nightly --version; cargo version",
    "bash scripts/check.sh -c cargo",
    "yarn --version",
    "mise exec cargo",
    "brew install rustup-notes; brew list rust",
    "bun --cwd apps/web run native",
    "npm run",
    "npm native",
    "bun test",
    "bun ../../package.json",
    "cd ../outside && bun run native",
    "pnpm deploy ./out",
    "yarn version",
    "bun run build:web",
    "cd apps/web\necho ok\ncd -\nbun run native",
    "pushd apps/web\nbun run native\npopd",
    "bunx effect-config checks --list",
    "printf $'don\\'t; cargo build\\n'",
    "rustup toolchain uninstall 1.80; rustup target remove wasm32; cargo uninstall a",
    "rustup toolchain list; rustup target list --installed",
    "bash -e scripts/check.sh 'cargo test'",
    "bash scripts/cargo",
    "curl -s https://example.com/run.sh | bash -s -- -c cargo",
    "bash -- -c cargo",
    "pwsh -File build.ps1 -Command cargo",
    "npm exec -w cargo -- bun test",
    "bun --cwd apps/web x --no-install effect-config checks",
    "cmd /c build.cmd cargo",
    "pnpm exec vitest cargo",
    "pwsh -File build.ps1 cargo",
    "npm run tool --ignore-scripts",
    "npm ci --ignore-scripts",
    "npm ci -w apps/web",
    "pnpm docker run --rm oven/bun:1.5.0 bun run native",
  ])("finds no Rust in the script %j", (script) =>
    Effect.gen(function* () {
      const files = { ...nativeScripts, [RUST]: step(script) };
      expect(yield* findRust(files)).toEqual([]);
    }),
  );

  it.effect("reads the escapes of PowerShell and cmd", () =>
    Effect.gen(function* () {
      const scripts = [
        ["pwsh", 'Write-Host "Run `"cargo`" locally"', 0],
        ["pwsh", '$text = @"\nsay "hi"; cargo test\n"@', 0],
        ["pwsh", '$dir = "C:\\build\\"\ncargo test', 1],
        ["cmd", "echo it's\r\ncargo test", 1],
        ["/bin/bash -e {0}", "cargo test", 1],
        ["python", "cargo = 1", 0],
        ["${{ matrix.absent }}", "cargo test", 1],
        ["${{ github.event.shell }}", "cargo test", 1],
        ["pwsh", "cd C:\\apps\nbun run native", 0],
        ["pwsh", "Set-Location apps\\web\nbun run native", 0],
        ["pwsh", "chdir apps/web\nbun run native", 0],
        ["pwsh", "sl apps/web; bun run native", 0],
        ["pwsh", "Push-Location apps/web\nbun run native", 0],
        ["pwsh", "Set-Location -Path apps/web\nbun run native", 0],
        ["pwsh", "Set-Location -Path .\nbun run native", 1],
        ["pwsh", "try { echo ok } finally { cargo build }", 1],
        ["pwsh", "$output = cargo test --locked 2>&1", 1],
        ["pwsh", "Start-Process cargo -ArgumentList 'test' -Wait", 1],
        ["pwsh", "Start-Process -ArgumentList cargo -FilePath notepad", 0],
        ["pwsh", "$output=bun run native", 1],
        ["pwsh", 'if ($env:PATH.Contains("cargo")) { echo ok }', 0],
        ["pwsh", '$tools = @("cargo"\n"rustc"); $x = @{ cargo = 1 }', 0],
        ["cmd", 'cmd /c "cargo test"', 1],
      ] as const;
      for (const [shell, script, count] of scripts) {
        const files = { ...nativeScripts, [RUST]: step(script, shell) };
        expect(yield* findRust(files), script).toHaveLength(count);
      }
    }),
  );

  it.effect.each<readonly [runsOn: string, isWindows: boolean]>([
    ["[self-hosted, Windows, X64]", true],
    ["win11-box", true],
    ["${{ vars.CI_RUNNER || 'windows-latest' }}", true],
    ["${{ vars.CI_WINDOWS_RUNNER }}", true],
    ["[self-hosted, linux]", false],
    ["[self-hosted, darwin]", false],
    ["${{ github.ref == 'a' && 'windows-latest' || 'linux-box' }}", false],
    ["agent", false],
    ["${{ github.ref == 'a' && 'ubuntu-latest' || 'win-box' }}", true],
    ["[self-hosted, ubuntu, win-vm]", false],
    ["[self-hosted, macos, win-vm]", false],
  ])("reads a script on %s for its own shell", ([runsOn, isWindows]) =>
    Effect.gen(function* () {
      const text = 'Write-Host "Run `"cargo`" locally"';
      const path = '$dir = "C:\\build\\"\ncargo test';
      const find = (script: string) =>
        findRust({ [RUST]: job(runsOn, `- run: ${JSON.stringify(script)}`) });
      expect(yield* find(text)).toHaveLength(isWindows ? 0 : 1);
      expect(yield* find(path)).toHaveLength(isWindows ? 1 : 0);
    }),
  );

  it.effect("reads the defaults of the job before those of the workflow", () =>
    Effect.gen(function* () {
      const withDefaults = (ofWorkflow: string, ofJob: string) =>
        job("agent", "- run: bun run native")
          .replace("jobs:", `defaults: { run: ${ofWorkflow} }\njobs:`)
          .replace("  build:", `  build:\n    defaults: { run: ${ofJob} }`);
      const python = "{ shell: python }";
      const web = "{ working-directory: apps/web }";
      for (const [ofWorkflow, ofJob, count] of [
        ["{ }", "{ }", 1],
        [python, "{ }", 0],
        ["{ }", python, 0],
        [python, "{ shell: bash }", 1],
        [web, "{ }", 0],
        ["{ }", web, 0],
        [web, "{ working-directory: . }", 1],
      ] as const) {
        const files = {
          ...nativeScripts,
          [RUST]: withDefaults(ofWorkflow, ofJob),
        };
        const found = yield* findRust(files);
        expect(found, `${ofWorkflow} ${ofJob}`).toHaveLength(count);
      }
    }),
  );

  it.effect("passes the runners that clouds rent out", () =>
    Effect.gen(function* () {
      for (const label of [
        "blacksmith-4vcpu-linux",
        "buildjet-4vcpu-linux",
        "depot-arm",
        "namespace-profile-big",
        "nscloud-amd64",
        "warp-x64",
        "codspeed-macro",
        "ubicloud-standard-2",
        "tenki-standard-autoscale",
        "ghcr.io/cirruslabs/macos-runner:sonoma",
      ]) {
        const files = { [RUST]: job(label, "- run: cargo test") };
        expect(yield* findRust(files), label).toEqual([]);
      }
    }),
  );

  const PLAYWRIGHT = ".github/workflows/browser.yml";
  const findPlaywright = (files: Readonly<Record<string, string>>) =>
    Effect.map(inspectWith(files), ({ findings }) =>
      findings.filter(({ code }) => code === "ci-self-hosted-playwright"),
    );
  const image = "mcr.microsoft.com/playwright:v1.60.0-noble";
  const inJob = (setting: string) =>
    job("agent", "- run: bun test").replace("    steps:", `    ${setting}\n$&`);
  const withAction = (action: string, input: string, folder = ".") => ({
    [PLAYWRIGHT]: job(
      "agent",
      `- { uses: ${action}, with: { ${input}, working-directory: ${folder} } }`,
    ),
  });

  it.effect.each<
    readonly [
      name: string,
      files: Readonly<Record<string, string>>,
      said: string,
    ]
  >([
    [
      "a command",
      { [PLAYWRIGHT]: run("bunx playwright install --with-deps chromium") },
      "(`vars.CI_RUNNER`) and uses `playwright install`. Give Playwright",
    ],
    [
      "a script of package.json",
      {
        [PLAYWRIGHT]: run("bun run e2e"),
        "package.json": withScripts({ e2e: "playwright test" }),
      },
      "`playwright test` through script `e2e` in package.json",
    ],
    [
      "a script called playwright",
      {
        [PLAYWRIGHT]: run("bun run playwright"),
        "package.json": withScripts({ playwright: "bunx playwright test" }),
      },
      "through script `playwright`",
    ],
    [
      "a composite action",
      {
        [PLAYWRIGHT]: job("agent", "- uses: ./.github/actions/setup"),
        [SETUP]:
          "runs:\n  using: composite\n  steps:\n    - { shell: bash, run: npx playwright install }",
      },
      "through the action ./.github/actions/setup",
    ],
    [
      "an action that is an image",
      {
        [PLAYWRIGHT]: job("agent", "- uses: ./.github/actions/setup"),
        [SETUP]: `runs: { using: docker, image: "docker://${image}" }`,
      },
      "the image `mcr.microsoft.com/playwright` through the action",
    ],
    [
      "the image of a step",
      { [PLAYWRIGHT]: job("agent", `- uses: docker://${image}`) },
      "the image `mcr.microsoft.com/playwright`",
    ],
    [
      "the container of a job",
      { [PLAYWRIGHT]: inJob(`container: ${image}`) },
      "the image `mcr.microsoft.com/playwright`",
    ],
    [
      "a container with settings",
      {
        [PLAYWRIGHT]: inJob(
          "container: { image: 'mcr.microsoft.com/playwright:v${{ needs.a.outputs.version }}' }",
        ),
      },
      "the image `mcr.microsoft.com/playwright`",
    ],
    [
      "a service",
      { [PLAYWRIGHT]: inJob(`services: { browser: { image: "${image}" } }`) },
      "the image `mcr.microsoft.com/playwright`",
    ],
    [
      "Playwright's own action",
      {
        [PLAYWRIGHT]: job(
          "agent",
          "- uses: microsoft/playwright-github-action@v1",
        ),
      },
      "`microsoft/playwright-github-action`",
    ],
    [
      "a command that an action runs",
      withAction("nick-fields/retry@v4", "command: npx playwright test"),
      "`playwright test`",
    ],
    [
      "a script that an action runs in a folder",
      {
        ...withAction("coactions/setup-xvfb@v1", "run: bun run e2e", "ui"),
        "ui/package.json": withScripts({ e2e: "playwright test" }),
      },
      "through script `e2e` in ui/package.json",
    ],
    [
      "a container that the matrix holds",
      {
        [PLAYWRIGHT]: inJob(
          `strategy: { matrix: { box: [{ image: "${image}" }] } }\n    container: \${{ matrix.box }}`,
        ),
      },
      "the image `mcr.microsoft.com/playwright`",
    ],
  ])("reports Playwright on a self-hosted runner: %s", ([, files, said]) =>
    Effect.gen(function* () {
      const found = yield* findPlaywright(files);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ severity: "error", file: PLAYWRIGHT });
      expect(found[0]?.message).toContain(said);
      expect(found[0]?.message).toContain("Job `build`");
    }),
  );

  it.effect.each<
    readonly [name: string, files: Readonly<Record<string, string>>]
  >([
    [
      "a runner of GitHub",
      { [PLAYWRIGHT]: job("ubuntu-latest", "- run: bunx playwright test") },
    ],
    [
      "a container on a runner of GitHub",
      {
        [PLAYWRIGHT]: inJob(`container: ${image}`).replace("agent", "macos-15"),
      },
    ],
    [
      "headless Chromium",
      {
        [PLAYWRIGHT]: job(
          "agent",
          "- run: chromium --headless=new --remote-debugging-port=9222 & bun test tests/cdp.test.ts",
        ),
      },
    ],
    [
      "another container",
      { [PLAYWRIGHT]: inJob("container: { image: 'oven/bun:1.5.0' }") },
    ],
    [
      "a script that no job starts",
      {
        [PLAYWRIGHT]: run("bun run unit"),
        "package.json": withScripts({
          unit: "bun test",
          e2e: "playwright test",
        }),
      },
    ],
    ["Rust", { [RUST]: run("cargo test") }],
    [
      "a command that an action runs on another machine",
      withAction("appleboy/ssh-action@v1", "command: npx playwright test"),
    ],
    [
      "a text for Python that an action runs",
      withAction(
        "nick-fields/retry@v4",
        "shell: python, command: npx playwright test",
      ),
    ],
  ])("passes %s", ([, files]) =>
    Effect.gen(function* () {
      expect(yield* findPlaywright(files)).toEqual([]);
    }),
  );

  const playwrightScripts = {
    "package.json": withScripts({
      unit: "bun test",
      cli: "echo playwright",
      e2e: "playwright test",
      i18n: "bun i18n.ts",
      "test:unit": "bun test",
      "test:e2e": "playwright test",
      "ci:web:e2e": "playwright test",
    }),
    "apps/web/package.json": '{ "scripts": { "e2e": "vitest" } }',
  };

  it.effect.each([
    "npx -y playwright@1.60.0 install",
    "npx @playwright/test@latest install",
    "npx --prefix web playwright install chromium",
    "playwright install-deps chromium",
    "bun run playwright test",
    "bun --bun playwright test --project=chromium",
    "yarn playwright install",
    "pnpm --filter @scope/web playwright test",
    "pnpm --filter @scope/web exec playwright install chromium",
    "pnpm -F web run playwright test",
    "cd $GITHUB_WORKSPACE && pnpm playwright test",
    "./node_modules/.bin/playwright test",
    "node node_modules/playwright/cli.js install",
    "node ./node_modules/@playwright/test/cli.js test",
    "bun node_modules/playwright-core/cli.js install",
    "python3 -m playwright install",
    "uv run --with pytest playwright install",
    "uvx --from playwright playwright install",
    "pwsh bin/Release/net8.0/playwright.ps1 install",
    "pwsh -ExecutionPolicy Bypass -File bin/playwright.ps1 install",
    "xvfb-run -a -s '-screen 0 1x1x24' npx playwright test",
    "cross-env CI=1 playwright test",
    "dotenv -e .env.test -- playwright test",
    "concurrently 'bun run unit' 'playwright test'",
    "start-server-and-test unit http://localhost:3000 'npx playwright test'",
    "start-server-and-test unit http://localhost:3000 e2e",
    "npx concurrently -k npm:unit npm:e2e",
    "run-s unit e2e",
    "npx npm-run-all --parallel unit e2e",
    "npm run e2e --if-present -- -w apps/web",
    "npm -w apps/web exec -- playwright test",
    "pnpm -w e2e",
    "pnpm cross-env CI=1 playwright test",
    "corepack pnpm playwright test",
    "call npx playwright test",
    "pipx run --spec playwright==1.60.0 playwright install",
    ".venv/Scripts/playwright.exe install",
    "mvn exec:java -D exec.mainClass=com.microsoft.playwright.CLI",
    "bunx playwright-cli open https://example.com",
    "npx @playwright/mcp@latest",
    "test-storybook --url http://localhost:6006",
    "bun add -d @playwright/test",
    "npm i -g playwright@1.60.0",
    "pip install 'playwright==1.60.0'",
    "pip3 install pytest-playwright",
    "dotnet tool install --global Microsoft.Playwright.CLI",
    `docker run --rm -v "$PWD:/src" ${image} bun test`,
    `sudo docker pull ${image}`,
    `docker build --build-arg BASE=${image} .`,
    `docker run --rm ${image} echo ok`,
    `podman create ${image}`,
    `nerdctl run ${image}`,
    `docker pull ${image.toUpperCase()}`,
    "yarn workspace @scope/docs exec playwright install chromium",
    "yarn workspace web playwright install --with-deps",
    "yarn workspace web add -D playwright",
    "yarn workspaces run playwright test",
    "yarn workspaces foreach -A --include web exec playwright install",
    'npx playwright@$(jq -r ".devDependencies.playwright" ui/package.json) install',
    "npx playwright@$(node -p \"require('playwright/package.json').version\") install",
    "npx playwright@`cat ui/version` install",
    "npx @playwright/test@${VERSION#*/} test",
    "node node_modules/.bin/playwright test",
    "deno run -A npm:playwright@1.60.0 install",
    "npx.cmd playwright install",
    "bunx --cwd web playwright test",
    "npx -w web playwright test",
    "npx --workspace web playwright test",
    "uv run --env-file .env playwright install",
    "npm i -E playwright",
    "pnpm add -w playwright",
    "poetry add --group dev playwright",
    "uv tool install pytest --with playwright",
    "run-p 'test:*'",
    "run-s 'ci:**'",
    "run-s 'c*:*:e2e'",
    "run-s 'test:e2e*'",
    "docker exec web playwright test",
    "npm-run-all 'e2e -- --headed'",
    "concurrently 'npm:ci:*'",
    "concurrently bun:e2e 'pnpm:unit --watch'",
    "npm run e2e --ignore-scripts",
    "percy exec -- npx playwright test",
    "npx @percy/cli exec -t 500 -- playwright test",
    "doppler run -- npx playwright test",
    "npx dotenv-cli -e .env -- playwright test",
    "npx c8 -r lcov playwright test",
    "nix develop .#ci -c npx playwright test",
    "docker compose -f ci.yml run --rm -T -e CI=1 web npx playwright test",
    "docker-compose exec web playwright test",
  ])("finds Playwright in the script %j", (script) =>
    Effect.gen(function* () {
      const files = { ...playwrightScripts, [PLAYWRIGHT]: step(script) };
      expect(yield* findPlaywright(files)).toHaveLength(1);
    }),
  );

  it.effect.each([
    "echo version=$(npx playwright --version)",
    "npx playwright merge-reports --reporter html ./all",
    "npx playwright show-report",
    "npx playwright test --list",
    "npx playwright install --dry-run",
    "npx playwright",
    "npx playwright uninstall --all",
    "npx @playwright/mcp --version",
    "echo playwright test; # playwright test",
    "rm -rf .cache/ms-playwright playwright-report",
    "bun test tests/playwright",
    "node scripts/check.js playwright",
    "node playwright.config.ts",
    "bun run cli",
    "bun install --frozen-lockfile",
    "npm uninstall playwright",
    "pip install -r playwright.txt",
    "uv run pytest",
    "poetry install",
    "grep -r playwright src",
    "grep -r com.microsoft.playwright.CLI pom.xml",
    "concurrently playwright unit",
    "concurrently e2e unit",
    "concurrently --names 'playwright test' 'bun run unit'",
    "run-s unit cli",
    "npm run e2e -w apps/web",
    "npm run e2e --workspace=apps/web",
    "npm run e2e --prefix apps/web",
    "npm -w apps/web run e2e",
    "npm run i18n add playwright",
    "npm run i18n -- add playwright",
    "corepack enable pnpm",
    `docker image inspect ${image}`,
    "docker run --rm mcr.microsoft.com/playwright-tools:1 ls",
    "docker run --rm oven/bun:1.5.0 echo playwright test",
    `docker pull example.com/${image}`,
    `echo docker pull ${image}`,
    "npx playwright clear-cache",
    "npx playwright show-trace trace.zip",
    "npx playwright help",
    "npm run playwright test",
    "bun --filter @scope/playwright build",
    "bun -F playwright run build",
    "bun --cwd packages/playwright run build",
    "node --test packages/playwright tests/unit",
    "npm install --prefix playwright",
    "npm install -w playwright",
    "npm install --workspace playwright",
    "pnpm install --filter playwright",
    "bun install --cwd playwright",
    "poetry install --without playwright",
    "poetry install --with playwright",
    "yarn workspace playwright build",
    "yarn workspace web e2e",
    "yarn workspaces foreach -A run e2e",
    "run-s 'ci:*'",
    "run-s 'test:*2'",
    "run-s test:unit",
    "concurrently -n e2e 'npm:test:u*'",
    "percy exec -- vitest playwright",
    "nix develop .#playwright",
    "docker compose up playwright",
    "docker compose run --rm playwright",
  ])("finds no Playwright in the script %j", (script) =>
    Effect.gen(function* () {
      const files = { ...playwrightScripts, [PLAYWRIGHT]: step(script) };
      expect(yield* findPlaywright(files)).toEqual([]);
    }),
  );

  const matrixJob = (matrix: string, runsOn: string, ...rest: string[]) =>
    [
      "on: { push: , workflow_dispatch: { inputs: { runner: { type: string, default: ubuntu-latest } } } }",
      "jobs:",
      "  build:",
      `    strategy: { matrix: ${matrix} }`,
      `    runs-on: ${runsOn}`,
      "    steps:",
      ...rest.map((line) => `      ${line}`),
    ].join("\n");
  const OS = "${{ matrix.os }}";

  it.effect.each<readonly [matrix: string, runsOn: string, steps: string[]]>([
    [
      "{ os: [ubuntu-latest, self-hosted] }",
      OS,
      ["- if: startsWith(matrix.os, 'ubuntu-')", "  run: cargo test"],
    ],
    [
      "{ os: [ubuntu-latest, agent] }",
      OS,
      ["- if: endsWith(matrix.os, '-LATEST')", "  run: cargo test"],
    ],
    [
      "{ os: [[ubuntu-latest], [self-hosted, linux]] }",
      OS,
      ["- if: \"!contains(matrix.os, 'self-hosted')\"", "  run: cargo test"],
    ],
    [
      "{ os: [[ubuntu-latest], [self-hosted, linux]] }",
      "${{ matrix.os[1] }}",
      ["- if: matrix.os[0] == 'ubuntu-latest'", "  run: cargo test"],
    ],
    [
      "{ target: [{ os: '${{ inputs.runner }}' }] }",
      "${{ matrix.target.os }}",
      ["- run: cargo test"],
    ],
    [
      "{ os: [ubuntu-latest, agent], exclude: [{ os: agent }] }",
      OS,
      ["- run: cargo test"],
    ],
  ])("passes a job of the matrix %s on %s", ([matrix, runsOn, steps]) =>
    Effect.gen(function* () {
      const files = { [RUST]: matrixJob(matrix, runsOn, ...steps) };
      expect(yield* findRust(files)).toEqual([]);
    }),
  );

  it.effect.each<
    readonly [matrix: string, runsOn: string, steps: string[], runner: string]
  >([
    [
      "{ target: [{ os: \"${{ vars.CI_RUNNER || 'ubuntu-latest' }}\" }] }",
      "${{ matrix.target.os }}",
      ["- run: cargo test"],
      "vars.CI_RUNNER",
    ],
    [
      "{ include: '${{ fromJSON(needs.a.outputs.b) }}' }",
      "self-hosted-ubuntu-24.04",
      ["- run: cargo test"],
      "self-hosted-ubuntu-24.04",
    ],
    [
      "{ os: [ubuntu-latest, agent], rust: [false, true], exclude: [{ os: ubuntu-latest }] }",
      OS,
      [
        "- if: matrix.rust && contains('one agent', matrix.os)",
        "  run: cargo test",
      ],
      "agent",
    ],
    [
      "{ include: [{ os: agent, sh: bash }] }",
      OS,
      ["- shell: ${{ matrix.sh }}", "  run: cargo test"],
      "agent",
    ],
  ])(
    "reports a job of the matrix %s on %s",
    ([matrix, runsOn, steps, runner]) =>
      Effect.gen(function* () {
        const files = { [RUST]: matrixJob(matrix, runsOn, ...steps) };
        const found = yield* findRust(files);
        expect(found).toHaveLength(1);
        expect(found[0]).toContain(`(\`${runner}\`)`);
      }),
  );

  it.effect("reads a workflow that only others call at its callers", () =>
    Effect.gen(function* () {
      const caller = (condition: string) =>
        `on: push\njobs:\n  call:\n    if: ${condition}\n    uses: ./.github/workflows/called.yml`;
      const called = (on: string) =>
        job("agent", "- run: cargo test").replace("on: push", on);
      for (const on of ["on: workflow_call", "on: [workflow_call]"]) {
        const files = { ".github/workflows/called.yml": called(on) };
        const none = yield* findRust({ ...files, [RUST]: caller("false") });
        expect(none).toEqual([]);
        const one = yield* findRust({ ...files, [RUST]: caller("true") });
        expect(one).toHaveLength(1);
        // Workflows of other repositories can call it.
        expect(yield* findRust(files)).toHaveLength(1);
      }
    }),
  );

  it.effect("ends where workflows or checks start each other", () =>
    Effect.gen(function* () {
      const call = (on: string, file: string) =>
        `on: ${on}\njobs:\n  call:\n    uses: ./.github/workflows/${file}`;
      const workflows = {
        [RUST]: call("push", "a.yml"),
        ".github/workflows/a.yml": call("workflow_call", "b.yml"),
        ".github/workflows/b.yml": call("workflow_call", "a.yml"),
      };
      expect(yield* findRust(workflows)).toEqual([]);
      const checks = {
        [RUST]: run("bunx effect-config checks"),
        ".effect-checks.json":
          '{ "checks": [{ "name": "all", "paths": ["**"], "run": "effect-config checks" }] }',
      };
      expect(yield* findRust(checks)).toEqual([]);
    }),
  );

  it.effect("reports what an input can switch on by hand", () =>
    Effect.gen(function* () {
      const byHand = job("agent", "- if: inputs.rust\n  run: cargo test");
      const on = (event: string) =>
        byHand.replace(
          "on: push",
          `on: { ${event}: { inputs: { rust: { type: boolean, default: false } } } }`,
        );
      const files = { [RUST]: on("workflow_dispatch") };
      expect(yield* findRust(files)).toHaveLength(1);
      const called = {
        ".github/workflows/called.yml": on("workflow_call"),
        [RUST]:
          "on: push\njobs:\n  call:\n    uses: ./.github/workflows/called.yml",
      };
      expect(yield* findRust(called)).toEqual([]);
    }),
  );

  it.effect("passes what it can't tell", () =>
    Effect.gen(function* () {
      const files = {
        ...nativeScripts,
        ".github/actions/again/action.yml":
          "inputs: { rust: }\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/again\n    - if: inputs.rust == 'yes'\n      run: cargo test\n      shell: bash",
      };
      const jobs = [
        job("${{ vars.BIG }}", "- run: cargo test"),
        job("{ group: builders }", "- run: cargo test"),
        job("${{ needs.a.outputs.runner }}", "- run: cargo test"),
        job(
          SELF_HOSTED,
          "- working-directory: ${{ matrix.a || github.job }}\n  run: bun run native",
        ),
        job(SELF_HOSTED, "- uses: ./.github/actions/absent"),
        job(SELF_HOSTED, "- uses: ./../elsewhere"),
        job(SELF_HOSTED, "- uses: ./.github/actions/again"),
        job(
          SELF_HOSTED,
          "- uses: ./.github/actions/again\n  with: { rust: no }",
        ),
      ];
      for (const text of jobs) {
        expect(yield* findRust({ ...files, [RUST]: text }), text).toEqual([]);
      }
      const passed = job(
        SELF_HOSTED,
        "- uses: ./.github/actions/again\n  with: { RUST: yes }",
      );
      expect(yield* findRust({ ...files, [RUST]: passed })).toHaveLength(1);
    }),
  );

  it.effect("reads what a shared workflow gets", () =>
    Effect.gen(function* () {
      const call = (name: string, inputs: string) =>
        `on: push\njobs:\n  build:\n    uses: ${SHARED}/${name}.yml@main\n    with: ${inputs}`;
      const scripts = '{ "scripts": { "format:check": "cargo fmt --check" } }';
      const verify = (inputs: string) =>
        findRust({
          "crates/package.json": scripts,
          [RUST]: call("effect-verify", inputs),
        });
      expect(yield* verify("{ working-directory: crates }")).toHaveLength(1);
      expect(
        yield* verify("{ working-directory: crates, run-format: false }"),
      ).toEqual([]);
      const groups =
        '\'[{ "paths": ["a.rs"], "run": "cargo test" }, { "paths": ["b"] }]\'';
      const tests = yield* findRust({
        [RUST]: call(
          "run-tests",
          `{ test-command: bun test, pull-request-test-groups: ${groups} }`,
        ),
      });
      expect(tests).toHaveLength(1);
    }),
  );

  it.effect("reads each script once, however many paths lead to it", () =>
    Effect.gen(function* () {
      const scripts = Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `s${index}`,
          `bun run s${index + 1} && bun run s${index + 1}`,
        ]),
      );
      const files = { [RUST]: run("bun run s0") };
      const clean = withScripts({ ...scripts, s40: "bun run s0" });
      const rust = withScripts({ ...scripts, s40: "cargo test" });
      expect(yield* findRust({ ...files, "package.json": clean })).toEqual([]);
      const found = yield* findRust({ ...files, "package.json": rust });
      expect(found).toHaveLength(1);
    }),
  );

  test("CLI binary runs end-to-end with --json on a real temp fixture", () => {
    using box = new Sandbox(makeCleanRepoFiles("."));
    const { exitCode, output } = box.cli(["--json", box.root]);
    expect(exitCode).toBe(0);
    expect(output).toContain('"totalErrors": 0');
    expect(output).toContain('"totalWarnings": 0');
  });
});
