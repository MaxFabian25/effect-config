import { describe, expect, it, test } from "@effect/vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import {
  extractBacktickScripts,
  extractMarkdownLinks,
  inspectDocsRepositories,
  inspectRepoDocs,
  parseYamlFrontmatter,
  stripCodeFences,
} from "../src/docs.ts";
import { inspectRepositories } from "../src/doctor.ts";
import { DoctorFileSystem } from "../src/fs.ts";
import { DoctorGitHub } from "../src/github.ts";
import { makeMemoryFs } from "./memory-fs.ts";
import { Sandbox } from "./sandbox.ts";

// Exactly as long as a sentence must be to count.
const UPLOAD_FACT =
  "The worker retries a failed upload three times and leaves `node_modules` in the outbox.";
const QUEUE_FACT =
  "An operator can empty the queue by hand, because every message in it names the file that it came from.";
/** 13 words, so a counted date would make it a long sentence. */
const SHORT_ENTRY =
  "The worker retries a failed upload three times before it gives up entirely.";
/** Only 11 words follow the colon. */
const DATED_PROSE =
  "2026-11-14 is when we agreed: the worker retries a failed upload three times before it stops.";

const HOME_TASKS = ["~", "/work/tasks"].join("");

const EXEMPT_TEXT = [
  "---",
  "description: The front matter of both files holds this same long sentence about uploads, retries and the outbox.",
  "---",
  "",
  "# A long heading that names a decision about uploads, retries, the outbox and the next run of the worker",
  "",
  "> The block quote of both files holds this same long sentence about uploads, retries, the outbox",
  "and its second line, which continues the quote without a mark, about uploads, retries and the next run.",
  "",
  "| The name of the upload that failed | The number of times that the worker tried it | The folder that now holds the file |",
  "| --- | --- | --- |",
  "| a | 3 | outbox |",
  "",
  "<!-- A generator wrote this file from the list of uploads, so change the list and run the generator again. -->",
  "",
  "```text",
  "The code block of both files holds this same long sentence about uploads, retries, the outbox and the next run.",
  "```",
  "",
  "Before you change how the worker retries an upload, read [the page that explains the outbox](../home.md) from start to end.",
  "",
  "Source: the maintainer's answer in the planning meeting about uploads, retries and the outbox on 5 January 2026.",
  "",
  "The worker retries a failed upload three times and leaves it for later.",
  "",
].join("\n");

function makeClean4ClassRepo(root: string): Record<string, string> {
  return {
    [`${root}/package.json`]: JSON.stringify({
      name: "clean-docs-repo",
      scripts: {
        verify: "bun test",
        check: "effect-tsgo tsc --noEmit",
      },
    }),
    [`${root}/AGENTS.md`]: [
      "# clean-docs-repo",
      "",
      "- Run `bun run verify` and `bun run check`.",
      "- Decisions live in [ADRs](docs/adr/).",
      "- External specs live in [Reference](docs/reference/vendor/).",
      "- Live feature checks live in [verify-app](.agents/skills/verify-app/SKILL.md).",
      "",
    ].join("\n"),
    [`${root}/docs/adr/0001-initial.md`]: "# 0001 Initial decision\n",
    [`${root}/docs/reference/vendor/README.md`]: [
      "---",
      "source: https://vendor.example/docs",
      "captured_at: 2026-11-29",
      "---",
      "",
      "# Vendor reference",
      "",
    ].join("\n"),
    [`${root}/docs/reference/vendor/api.md`]: "# Vendor API\n",
    [`${root}/.agents/skills/verify-app/SKILL.md`]:
      "---\nname: verify-app\ndescription: Verify app\n---\n\nSee [features](features/README.md).\n",
    [`${root}/.agents/skills/verify-app/features/README.md`]:
      "# Features\n\n- [Invoices](invoices.md)\n",
    [`${root}/.agents/skills/verify-app/features/invoices.md`]:
      "# Invoices\n\n## Sub-features\n",
  };
}

describe("effect-doctor docs", () => {
  test("pure markdown parsers ignore fenced blocks, external URIs, footnotes, and support reference links", () => {
    const md = [
      "See [ADR](docs/adr/0001.md#top), [Ref][adr2], [Spaced][sp], [^1], [Web](https://example.com) and `inline [Fake](missing.md)`.",
      "Run `bun run verify`, `npm run check`, and `bun run <placeholder>`.",
      "",
      "[adr2]: docs/adr/0002.md",
      "[sp]: <docs/adr/0003 spaced.md>",
      "[^1]: Benchmarks showed it was faster.",
      "[ext]: https://example.com/docs",
      "",
      "```md",
      "[Ignored](does-not-exist.md)",
      "[ignored-ref]: docs/adr/phantom.md",
      "`bun run phantom-in-fence`",
      "```",
    ].join("\n");

    expect(stripCodeFences(md)).not.toContain("does-not-exist.md");
    expect(extractMarkdownLinks(md)).toEqual([
      "docs/adr/0001.md#top",
      "docs/adr/0002.md",
      "docs/adr/0003 spaced.md",
    ]);
    expect(extractBacktickScripts(md)).toEqual([
      { runner: "bun", name: "verify" },
      { runner: "npm", name: "check" },
    ]);
    expect(
      parseYamlFrontmatter(
        "---\nsource: vendor\ncaptured_at: 2026-11-29\n---\n",
      ),
    ).toEqual({ source: "vendor", captured_at: "2026-11-29" });
  });

  it.effect(
    "clean 4-class repository passes with zero errors and warnings",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/clean-docs";
        const report = yield* inspectDocsRepositories([root], { strict: true });
        expect(report.exitCode).toBe(0);
        expect(report.totalErrors).toBe(0);
        expect(report.totalWarnings).toBe(0);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs(makeClean4ClassRepo("/virtual/clean-docs")),
        ),
      ),
  );

  it.effect("fails closed when target directory does not exist", () =>
    Effect.gen(function* () {
      const report = yield* inspectDocsRepositories(
        ["/virtual/does-not-exist"],
        { strict: true },
      );
      expect(report.exitCode).toBe(1);
      expect(report.totalErrors).toBe(1);
      expect(report.repos[0]?.findings[0]?.code).toBe("docs-dir-missing");
    }).pipe(Effect.provideService(DoctorFileSystem, makeMemoryFs({}))),
  );

  it.effect(
    "allows bun run <file> and bun run <bin> while keeping npm/pnpm strict",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/bun-run";
        const findings = yield* inspectRepoDocs(root);
        const missing = findings
          .filter((f) => f.code === "docs-missing-script")
          .map((f) => f.message);
        expect(missing).toHaveLength(2);
        expect(missing.some((m) => m.includes("`tsc`"))).toBe(true);
        expect(missing.some((m) => m.includes("`really-missing`"))).toBe(true);
        expect(missing.some((m) => m.includes("`index.ts`"))).toBe(false);
        expect(missing.some((m) => m.includes("`oxlint`"))).toBe(false);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            // Bun reads comments and trailing commas in this file.
            "/virtual/bun-run/package.json":
              '{ "scripts": { "test": "bun test", } } // Checks\n',
            "/virtual/bun-run/index.ts": "export const ok = true;\n",
            "/virtual/bun-run/node_modules/.bin/oxlint": "#!/bin/sh\n",
            "/virtual/bun-run/node_modules/.bin/tsc": "#!/bin/sh\n",
            "/virtual/bun-run/AGENTS.md": [
              "# bun-run-app",
              "- `bun run test`",
              "- `bun run index.ts`",
              "- `bun run oxlint --type-aware`",
              "- `npm run tsc`",
              "- `bun run really-missing`",
            ].join("\n"),
          }),
        ),
      ),
  );

  it.effect(
    "resolves reference-style Markdown links for both reachability and broken-link checks",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/ref-links";
        const findings = yield* inspectRepoDocs(root);
        expect(findings.some((f) => f.code === "docs-orphan-file")).toBe(false);
        expect(
          findings.some(
            (f) =>
              f.code === "docs-broken-link" &&
              f.message.includes("docs/adr/missing.md"),
          ),
        ).toBe(true);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/ref-links/README.md": [
              "See [the ADR][adr1] and [gone][g].",
              "",
              "[adr1]: docs/adr/0001-x.md",
              "[g]: docs/adr/missing.md",
            ].join("\n"),
            "/virtual/ref-links/docs/adr/0001-x.md": "# ADR 1\n",
          }),
        ),
      ),
  );

  it.effect.each<[string, string, ReadonlyArray<string>]>([
    [
      "brackets in a target",
      '[Login](app/(auth)/login.tsx), [a](a.md "A (title"), [b](<b (c).md>)',
      ["a.md", "b (c).md"],
    ],
    [
      "inline code that starts a line with three backticks",
      "```bun run x``` starts it.\n\n[a](a.md)",
      ["a.md"],
    ],
    ["an HTML comment", "<!-- [a](a.md)\n[b]: b.md -->\n\n[c]: c.md", ["c.md"]],
    [
      "the marks of an HTML comment in inline code",
      "`<!--` opens it, [a](a.md) shows it.\n\n[b]: b.md\n\n`-->` closes it.",
      ["a.md", "b.md"],
    ],
    [
      "a paragraph that starts with a label",
      "[Note]: this only works on macOS.\n\n[Careful]: don't run it.\n\n[Bun]: version (1.5.0) has it.",
      [],
    ],
    [
      "a link definition with a title",
      "[a]: a.md \"A 'title'\"\n[b]: <b c.md> (B)\n[c]:\n  c.md",
      ["a.md", "b c.md", "c.md"],
    ],
  ])("reads links in a text with %s", ([_name, text, broken]) =>
    Effect.gen(function* () {
      const findings = yield* inspectRepoDocs("/virtual/link-forms");
      expect(
        findings.map((f) => [f.code, /`(.+?)`/u.exec(f.message)?.[1]]),
      ).toEqual(broken.map((target) => ["docs-broken-link", target]));
    }).pipe(
      Effect.provideService(
        DoctorFileSystem,
        makeMemoryFs({
          "/virtual/link-forms/README.md": text,
          "/virtual/link-forms/app/(auth)/login.tsx": "",
        }),
      ),
    ),
  );

  it.effect(
    "does not ignore build/tasks subdirs inside docs/ or nested tasks/AGENTS.md, but always skips node_modules, .venv and nested checkouts",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/depth-ignore";
        const findings = yield* inspectRepoDocs(root, { maxAgentsBytes: 100 });
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          ["docs-agents-size", "tasks/AGENTS.md"],
          ["docs-skill-missing-entrypoint", ".agents/skills/helper"],
          ["docs-skill-missing-entrypoint", ".agents/skills/py"],
          ["docs-taxonomy-unknown-subdir", "docs/build/howto.md"],
          ["docs-taxonomy-unknown-subdir", "docs/tasks/todo.md"],
          ["docs-reference-missing-metadata", "docs/reference/build/spec.md"],
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/depth-ignore/.git": "gitdir: /elsewhere\n",
            "/virtual/depth-ignore/.agents/skills/shared/.git":
              "gitdir: /virtual/depth-ignore/.git/modules/shared\n",
            "/virtual/depth-ignore/.agents/skills/shared/SKILL.md":
              "See [broken](missing.md).\n",
            "/virtual/depth-ignore/AGENTS.md":
              "See [ref](docs/reference/build/spec.md).\n",
            "/virtual/depth-ignore/docs/build/howto.md": "# Build\n",
            "/virtual/depth-ignore/docs/tasks/todo.md": "# Todo\n",
            "/virtual/depth-ignore/docs/reference/build/spec.md": "# Spec\n",
            "/virtual/depth-ignore/tasks/AGENTS.md": "x".repeat(150),
            "/virtual/depth-ignore/docs/node_modules/pkg/index.md":
              "See [broken](nope.md).\n",
            "/virtual/depth-ignore/.agents/skills/helper/node_modules/lib/README.md":
              "See [broken](missing.md).\n",
            "/virtual/depth-ignore/.agents/skills/py/.venv/lib/README.md":
              "See [broken](missing.md).\n",
            "/virtual/depth-ignore/.worktrees/issue-1/.git":
              "gitdir: /virtual/depth-ignore/.git/worktrees/issue-1\n",
            "/virtual/depth-ignore/.worktrees/issue-1/AGENTS.md": "x".repeat(
              150,
            ),
          }),
        ),
      ),
  );

  it.effect(
    "detects AGENTS.md byte budget overflow, nested AGENTS.md, and SKILL.md byte budget",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/oversized";
        const findings = yield* inspectRepoDocs(root, { maxAgentsBytes: 200 });
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          ["docs-agents-size", "AGENTS.md"],
          ["docs-agents-size", "app/AGENTS.md"],
          ["docs-missing-script", "app/AGENTS.md"],
          ["docs-skill-size", ".agents/skills/verify-app/SKILL.md"],
          ["docs-orphan-file", "docs/adr/0001-initial.md"],
          ["docs-orphan-file", "docs/reference/vendor/README.md"],
          ["docs-orphan-file", "docs/reference/vendor/api.md"],
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/oversized"),
            "/virtual/oversized/AGENTS.md": `${"x".repeat(250)}\n`,
            "/virtual/oversized/app/package.json": JSON.stringify({
              name: "subapp",
              scripts: { test: "bun test" },
            }),
            "/virtual/oversized/app/AGENTS.md": `${"y".repeat(250)}\nRun \`bun run app-missing\`.\n`,
            "/virtual/oversized/.agents/skills/verify-app/SKILL.md": "s".repeat(
              16_000,
            ),
          }),
        ),
      ),
  );

  it.effect(
    "detects missing SKILL.md entrypoints under .agents/skills and shadow .codex/skills trees",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/skill-hygiene";
        const findings = yield* inspectRepoDocs(root);
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          ["docs-skill-missing-entrypoint", ".agents/skills/retired-lane"],
          ["docs-shadow-codex-skills", ".codex/skills/legacy-helper/SKILL.md"],
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/skill-hygiene"),
            "/virtual/skill-hygiene/.agents/skills/retired-lane/notes.md":
              "# Leftover notes without SKILL.md\n",
            "/virtual/skill-hygiene/.codex/skills/legacy-helper/SKILL.md":
              "---\nname: legacy-helper\n---\n",
          }),
        ),
      ),
  );

  it.effect(
    "takes a folder that groups skills as it is, until no skill is left in it",
    () =>
      Effect.gen(function* () {
        const findings = yield* inspectRepoDocs("/virtual/skill-groups");
        expect(
          findings
            .filter((f) => f.code === "docs-skill-missing-entrypoint")
            .map((f) => f.file),
        ).toEqual([".agents/skills/emptied"]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/skill-groups"),
            "/virtual/skill-groups/.agents/skills/workflows/finance/invoice/SKILL.md":
              "---\nname: invoice\n---\n",
            "/virtual/skill-groups/.agents/skills/workflows/finance/shared/notes.md":
              "# Notes that the finance skills share\n",
            "/virtual/skill-groups/.agents/skills/emptied/finance/invoice/notes.md":
              "# Leftover notes of a deleted skill\n",
          }),
        ),
      ),
  );

  it.effect(
    "detects wiki, WIP subdirs/filenames in allowed subdirs, root docs, unknown subdirs, and shadow features",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/messy";
        const findings = yield* inspectRepoDocs(root);
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          ["docs-wip-research-file", "docs/adr/0002-rollout-plan.md"],
          ["docs-wip-research-file", "docs/billing-research.md"],
          ["docs-shadow-verify-feature", "docs/features/invoices.md"],
          ["docs-shadow-verify-feature", "docs/invoices.md"],
          ["docs-taxonomy-unknown-subdir", "docs/misc/foo.md"],
          ["docs-taxonomy-root-file", "docs/operations.md"],
          ["docs-wip-research-file", "docs/research/spike.md"],
          ["docs-wip-research-file", "docs/reviews/r1.md"],
          ["docs-wip-research-file", "docs/setup-evidence/e1.md"],
          ["docs-disallowed-wiki", "docs/wiki/notes.md"],
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/messy"),
            "/virtual/messy/docs/wiki/notes.md": "# Wiki\n",
            "/virtual/messy/docs/billing-research.md": "# Research\n",
            "/virtual/messy/docs/research/spike.md": "# Spike\n",
            "/virtual/messy/docs/reviews/r1.md": "# Review\n",
            "/virtual/messy/docs/setup-evidence/e1.md": "# Evidence\n",
            "/virtual/messy/docs/adr/0002-rollout-plan.md": "# Plan\n",
            "/virtual/messy/docs/operations.md": "# Ops\n",
            "/virtual/messy/docs/invoices.md": "# Shadow root\n",
            "/virtual/messy/docs/features/invoices.md": "# Shadow subdir\n",
            "/virtual/messy/docs/misc/foo.md": "# Unknown subdir\n",
          }),
        ),
      ),
  );

  it.effect(
    "detects broken/escaping links, orphan docs, missing verify features, orphan features, and per-file vs missing reference metadata",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/broken";
        const findings = yield* inspectRepoDocs(root);
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          [
            "docs-orphan-feature-file",
            ".agents/skills/verify-app/features/unlinked.md",
          ],
          [
            "docs-verify-skill-missing-features",
            ".agents/skills/verify-empty/SKILL.md",
          ],
          ["docs-broken-link", "AGENTS.md"],
          ["docs-broken-link", "AGENTS.md"],
          ["docs-broken-link", "apps/web/README.md"],
          ["docs-orphan-file", "docs/adr/0001-orphan.md"],
          ["docs-reference-missing-metadata", "docs/reference/untagged.md"],
        ]);
        const links = findings
          .filter((f) => f.code === "docs-broken-link")
          .map((f) => f.message);
        expect(links[0]).toContain("docs/adr/nope.md");
        expect(links[1]).toContain("resolves outside the repository");
        expect(links[2]).toContain("apps/web/missing.md");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/broken/AGENTS.md":
              "# Broken\n\nSee [Missing](docs/adr/nope.md), [Escape](../../outside.md), [Ref](docs/reference/untagged.md), and [Tagged](docs/reference/tagged.md).\n",
            // Nothing links to this README, so the ADR that it links to stays an orphan.
            "/virtual/broken/apps/web/README.md":
              "# Web\n\nSee [Missing](missing.md), the [tool](../../packages/tool/README.md) and the [ADR](../../docs/adr/0001-orphan.md).\n",
            "/virtual/broken/packages/tool/README.md": "# Tool\n",
            "/virtual/broken/docs/adr/0001-orphan.md": "# Orphan ADR\n",
            "/virtual/broken/docs/reference/untagged.md": "# No frontmatter\n",
            "/virtual/broken/docs/reference/tagged.md":
              "---\nsource_url: https://example.com/spec\ncaptured_at: 2026-11-29\n---\n# Tagged\n",
            "/virtual/broken/.agents/skills/verify-app/SKILL.md":
              "---\nname: verify-app\ndescription: Verify\n---\n",
            "/virtual/broken/.agents/skills/verify-app/features/README.md":
              "# Features\n\n- [A](a.md)\n",
            "/virtual/broken/.agents/skills/verify-app/features/a.md": "# A\n",
            "/virtual/broken/.agents/skills/verify-app/features/unlinked.md":
              "# Unlinked\n",
            "/virtual/broken/.agents/skills/verify-empty/SKILL.md":
              "---\nname: verify-empty\ndescription: Empty\n---\n",
          }),
        ),
      ),
  );

  it.effect(
    "inspectRepositories with { docs: true } merges doc findings with TS/Effect findings",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/combined";
        const withoutDocs = yield* inspectRepositories([root], { docs: false });
        const withDocs = yield* inspectRepositories([root], { docs: true });

        expect(
          withoutDocs.repos[0]?.findings.some(
            (f) => f.code === "docs-disallowed-wiki",
          ),
        ).toBe(false);
        expect(
          withDocs.repos[0]?.findings.some(
            (f) => f.code === "docs-disallowed-wiki",
          ),
        ).toBe(true);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/combined/package.json": JSON.stringify({
              name: "combined-app",
              dependencies: { effect: "4.1.7" },
            }),
            "/virtual/combined/AGENTS.md":
              "Read `node_modules/effect/AGENTS.md`.\n",
            "/virtual/combined/docs/wiki/legacy.md": "# Legacy\n",
          }),
        ),
        Effect.provideService(
          DoctorGitHub,
          DoctorGitHub.of({
            inspectDefaultBranchProtection: () => Effect.die("unused"),
          }),
        ),
      ),
  );

  it.effect(
    "validates .effect-docs.json strictly and rejects excess properties",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/bad-cfg";
        const findings = yield* inspectRepoDocs(root);
        expect(findings.some((f) => f.code === "docs-config-invalid")).toBe(
          true,
        );
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/bad-cfg"),
            "/virtual/bad-cfg/.effect-docs.json": JSON.stringify({
              allowPublicGuides: true,
              unknownExtraField: 123,
            }),
          }),
        ),
      ),
  );

  it.effect(
    "reports two files that share long sentences once, with both places",
    () =>
      Effect.gen(function* () {
        const findings = yield* inspectRepoDocs("/virtual/copies");
        const copies = findings.filter(
          (f) => f.code === "docs-repeated-sentence",
        );
        expect(copies.map((f) => [f.severity, f.file])).toEqual([
          ["error", "packages/a/README.md"],
          ["error", "packages/b/README.md"],
        ]);
        expect(copies[0]?.message).toContain(
          "README.md:5 and packages/a/README.md:9 share 2 long sentences",
        );
        expect(copies[0]?.message).toContain("leaves `node_modules` in");
        expect(copies[0]?.message).toContain("link to it from the other");
        expect(copies[1]?.message).toContain(
          "README.md:5 and packages/b/README.md:3 share a long sentence",
        );
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/copies/README.md": [
              "# Copies",
              "",
              "Short text.",
              "Another line of the paragraph.",
              UPLOAD_FACT,
              "",
              `- ${QUEUE_FACT}`,
            ].join("\n"),
            // Marks, case, line breaks and link targets differ, but the words agree.
            "/virtual/copies/packages/a/README.md": [
              "---",
              "name: a",
              "---",
              "",
              "```sh",
              "echo code",
              "```",
              "",
              UPLOAD_FACT.replace("failed upload", "**failed**\n`upload`"),
              "",
              `| 1 | ${QUEUE_FACT.replace("queue", "[queue](https://example.com/q)")} |`,
            ].join("\n"),
            "/virtual/copies/packages/b/README.md": `# B\n\n${UPLOAD_FACT}\n`,
          }),
        ),
      ),
  );

  it.effect("compares dated entries without their dates", () =>
    Effect.gen(function* () {
      const findings = yield* inspectRepoDocs("/virtual/dated");
      const copies = findings.filter(
        (f) => f.code === "docs-repeated-sentence",
      );
      expect(copies.map((f) => f.message.split(". Keep")[0])).toEqual([
        `README.md:3 and a/README.md:3 share a long sentence "${UPLOAD_FACT.slice(0, -1)}"`,
        `README.md:3 and b/README.md:1 share a long sentence "${UPLOAD_FACT.slice(0, -1)}"`,
        `README.md:3 and c/README.md:2 share a long sentence "${UPLOAD_FACT.slice(0, -1)}"`,
        `g/README.md:1 and h/README.md:1 share a long sentence "${DATED_PROSE.slice(0, -1)}"`,
      ]);
    }).pipe(
      Effect.provideService(
        DoctorFileSystem,
        makeMemoryFs({
          "/virtual/dated/README.md": `# Log\n\n- 2026-11-14: ${UPLOAD_FACT}\n`,
          "/virtual/dated/a/README.md": `# A\n\n- **2026-11-15:** ${UPLOAD_FACT}\n`,
          "/virtual/dated/b/README.md": `2026-11-16 09:30 CET, finding: ${UPLOAD_FACT}\n`,
          "/virtual/dated/c/README.md": `- 2026-11-17 09:30 CET,\n  finding: ${UPLOAD_FACT}\n`,
          // A date or label that links to the fact's home makes the sentence a pointer.
          "/virtual/dated/f/README.md": `- [2026-11-14](../README.md): ${UPLOAD_FACT}\n- 2026-11-14, [log](../README.md): ${UPLOAD_FACT}\n- 2026-11-14, source: ${UPLOAD_FACT}\n- 2026-11-14: Source: ${UPLOAD_FACT}\n- 2026-11-14 09:30 CET: Source: ${UPLOAD_FACT}\n- 2026-11-14 09:30 CET, source: ${UPLOAD_FACT}\n- 2026-11-14, finding: Source: ${UPLOAD_FACT}\n`,
          // This date is part of the sentence.
          "/virtual/dated/g/README.md": `${DATED_PROSE}\n`,
          "/virtual/dated/h/README.md": `${DATED_PROSE}\n`,
          // The words after the date are too few to count as a long sentence.
          "/virtual/dated/d/README.md": `- 2026-11-14: ${SHORT_ENTRY}\n`,
          "/virtual/dated/e/README.md": `- 2026-11-14: ${SHORT_ENTRY}\n`,
        }),
      ),
    ),
  );

  it.effect(
    "accepts repeated text that is quoted, structural, short, a pointer or an allowed copy",
    () =>
      Effect.gen(function* () {
        const findings = yield* inspectRepoDocs("/virtual/no-copies");
        expect(findings).toEqual([]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/no-copies/.effect-docs.json": JSON.stringify({
              allowedCopyPaths: ["templates/"],
            }),
            "/virtual/no-copies/templates/README.md": `${UPLOAD_FACT}\n`,
            "/virtual/no-copies/a/README.md": `${UPLOAD_FACT}\n\n${EXEMPT_TEXT}`,
            "/virtual/no-copies/b/README.md": EXEMPT_TEXT,
            "/virtual/no-copies/home.md": "# Home\n",
          }),
        ),
      ),
  );

  it.effect(
    "reports links and code marks that name an entry below a temporary folder",
    () =>
      Effect.gen(function* () {
        const findings = yield* inspectRepoDocs("/virtual/temporary");
        const pointers = findings.filter(
          (f) => f.code === "docs-temporary-target",
        );
        expect(pointers.every((f) => f.severity === "error")).toBe(true);
        expect(
          pointers.map((f) => f.message.replace(/, which goes away.*/u, "")),
        ).toEqual([
          "README.md:4 points to `tasks/2026-01-05-trial/notes.md`",
          `README.md:5 points to \`${HOME_TASKS}/2026-01-05-trial\``,
          "README.md:6 points to `./tasks/trial/`",
          "README.md:3 points to `tasks/2026-01-05-trial/log.md`",
          "docs/adr/0001-x.md:1 points to `../../tasks/trial`",
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/temporary/.effect-docs.json": JSON.stringify({
              temporaryPaths: ["tasks/"],
            }),
            "/virtual/temporary/README.md": [
              "# Temporary",
              "",
              "See the [log](tasks/2026-01-05-trial/log.md) and [ADR](docs/adr/0001-x.md).",
              "See `tasks/2026-01-05-trial/notes.md`.",
              `Run \`cat ${HOME_TASKS}/2026-01-05-trial\`.`,
              "Open `./tasks/trial/`.",
              "Each task keeps its files in `tasks/<date>-<name>/`, below `tasks/`.",
              `Older ones are in \`${HOME_TASKS}/\`, \`tasks/YYYY-MM-DD-NAME/\` and \`tasks/*/notes.md\`.`,
              "The server answers `tasks/get`, and `src/tasks/2026/run.ts` holds its code.",
              "",
              "```sh",
              "cat tasks/2026-01-05-other/notes.md",
              "```",
            ].join("\n"),
            "/virtual/temporary/docs/adr/0001-x.md":
              "See [the trial](../../tasks/trial).\n",
            "/virtual/temporary/tasks/trial/notes.md":
              "See `tasks/2026-01-05-trial/notes.md`.\n",
            "/virtual/temporary/tasks/2026-01-05-trial/log.md": "# Log\n",
          }),
        ),
      ),
  );

  it.effect("names no temporary folder on its own", () =>
    Effect.gen(function* () {
      const findings = yield* inspectRepoDocs("/virtual/no-temporary");
      expect(findings).toEqual([]);
    }).pipe(
      Effect.provideService(
        DoctorFileSystem,
        makeMemoryFs({
          "/virtual/no-temporary/README.md":
            "See `tasks/2026-01-05-trial/notes.md`.\n",
        }),
      ),
    ),
  );

  it.effect(
    "honors allowPublicGuides and works on non-JS repos without package.json",
    () =>
      Effect.gen(function* () {
        const root = "/virtual/rust-repo";
        const report = yield* inspectDocsRepositories([root], { strict: true });
        expect(report.exitCode).toBe(0);
        expect(report.repos[0]?.name).toBe("rust-repo");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/rust-repo/.effect-docs.json": JSON.stringify({
              allowPublicGuides: true,
            }),
            "/virtual/rust-repo/AGENTS.md":
              "# rust-repo\n\nSee [Guide](docs/guide/quickstart.md).\n",
            "/virtual/rust-repo/docs/guide/quickstart.md": "# Quickstart\n",
          }),
        ),
      ),
  );

  it.effect(
    "matches Git's names for a nested checkout and for letters that the disk stores in two parts",
    () =>
      Effect.gen(function* () {
        const findings = yield* inspectRepoDocs("/virtual/names");
        expect(findings.map((f) => [f.code, f.file])).toEqual([
          ["docs-broken-link", "\u0061\u030A/README.md"],
          ["docs-broken-link", "\u006F\u0308/README.md"],
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          DoctorFileSystem.of({
            ...makeMemoryFs({
              "/virtual/names/README.md": "See [the checkout](nested).\n",
              "/virtual/names/nested/README.md": "See [gone](missing.md).\n",
              "/virtual/names/\u0061\u030A/README.md":
                "See [gone](missing.md).\n",
              "/virtual/names/\u006F\u0308/README.md":
                "See [gone](missing.md).\n",
            }),
            gitFiles: () =>
              Effect.succeed([
                "README.md",
                "nested/",
                "\u00E5/README.md",
                "\u006F\u0308/README.md",
              ]),
          }),
        ),
      ),
  );

  test("the built command reads its own … and curly quotes on Bun", () => {
    using repo = new Sandbox({
      ".effect-docs.json": JSON.stringify({ temporaryPaths: ["tasks"] }),
      "README.md": `Each task keeps its notes in \`tasks/…/notes.md\`.\n\nThey said “done.” ${UPLOAD_FACT}\n`,
      "packages/a/README.md": UPLOAD_FACT,
    });
    const built = path.resolve(import.meta.dirname, "../dist/bin.js");
    const { output } = repo.run([
      process.execPath,
      "--no-env-file",
      built,
      "docs",
      "--json",
      ".",
    ]);
    expect(
      [...output.matchAll(/"code": "([^"]+)"/gu)].map((match) => match[1]),
    ).toEqual(["docs-repeated-sentence"]);
  });

  test("checks the files that Git does not ignore, and all files outside Git", () => {
    const broken = "See [gone](missing.md).\n";
    using repo = new Sandbox({
      ".gitignore": "cache/\n",
      "README.md": "See [deleted](deleted/README.md).\n",
      "tracked/README.md": broken,
      "new/README.md": broken,
      "cache/README.md": broken,
      "cache/forced/README.md": broken,
      "deleted/README.md": "# Deleted\n",
    });
    using other = new Sandbox({ "README.md": "# Other\n" });
    const brokenLinks = (dir = ".", env = {}) =>
      [
        ...repo
          .cli(["docs", "--json", dir], env)
          .output.matchAll(/"docs-broken-link"[^}]*"file": "([^"]+)"/gu),
      ].map((match) => match[1]);

    expect(brokenLinks()).toEqual([
      "cache/README.md",
      "cache/forced/README.md",
      "new/README.md",
      "tracked/README.md",
    ]);

    repo.git("init", "-q");
    repo.git("add", ".gitignore", "README.md", "tracked", "deleted");
    repo.git("add", "-f", "cache/forced/README.md");
    fs.rmSync(path.join(repo.root, "deleted"), { recursive: true });
    const visible = [
      "README.md",
      "cache/forced/README.md",
      "new/README.md",
      "tracked/README.md",
    ];
    expect(brokenLinks()).toEqual(visible);

    // A hook of another repository points Git there through the environment.
    other.git("init", "-q");
    other.git("add", "README.md");
    const gitDir = path.join(other.root, ".git");
    expect(
      brokenLinks(".", {
        GIT_DIR: gitDir,
        GIT_INDEX_FILE: path.join(gitDir, "index"),
      }),
    ).toEqual(visible);

    // Git lists nothing in an ignored folder, which must not read as clean.
    repo.git("rm", "-q", "--cached", "-r", "cache");
    expect(brokenLinks("cache")).toEqual(["README.md", "forced/README.md"]);
  });

  test("CLI supports docs, --docs, --max-agents-bytes, --allow-public-guides, and fails closed on bad flags or missing dirs", () => {
    using repo = new Sandbox(makeClean4ClassRepo("."));
    const { root } = repo;
    const clean = repo.cli(["docs", "--strict", "--json", root]);
    expect(clean.exitCode).toBe(0);
    expect(JSON.parse(clean.output)).toMatchObject({
      totalErrors: 0,
      totalWarnings: 0,
    });

    const missingDir = repo.cli(["docs", "--strict", `${root}/nope`]);
    expect(missingDir.exitCode).toBe(1);
    expect(missingDir.output).toContain("docs-dir-missing");

    const budget = ["--max-agents-bytes", "20"];
    const tightBudget = repo.cli(["docs", "--strict", ...budget, root]);
    expect(tightBudget.exitCode).toBe(1);
    expect(tightBudget.output).toContain("docs-agents-size");

    repo.write({
      "docs/guide/start.md": "# Start\n",
      "AGENTS.md": `${repo.read("AGENTS.md")}- Guide: [Start](docs/guide/start.md)\n`,
    });
    const guideBlocked = repo.cli(["docs", "--strict", root]);
    expect(guideBlocked.exitCode).toBe(1);
    expect(guideBlocked.output).toContain("docs-taxonomy-unknown-subdir");
    const allowed = ["docs", "--strict", "--allow-public-guides", root];
    expect(repo.cli(allowed).exitCode).toBe(0);

    const combined = repo.cli(["--docs", root]);
    expect(combined.exitCode).toBe(1);
    expect(combined.output).toContain("docs-taxonomy-unknown-subdir");

    for (const badArgs of [
      ["docs", "--bogus-flag"],
      ["docs", "--max-agents-bytes", "abc"],
      ["docs", "--max-agents-bytes", "0"],
      ["docs", "--max-agents-bytes", "-1"],
      ["docs", "--max-agents-bytes", "1e3"],
    ]) {
      expect(repo.cli(badArgs).exitCode).toBe(2);
    }
  }, 30_000);
});
