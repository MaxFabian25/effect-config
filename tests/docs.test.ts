import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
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
import { DoctorFileSystem, DoctorFsError } from "../src/fs.ts";

function makeMemoryFs(files: Readonly<Record<string, string>>) {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(files)) {
    normalized.set(path.resolve(key), value);
  }

  return DoctorFileSystem.of({
    exists: (filePath) => {
      const resolved = path.resolve(filePath);
      if (normalized.has(resolved)) return Effect.succeed(true);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      for (const key of normalized.keys()) {
        if (key.startsWith(prefix)) return Effect.succeed(true);
      }
      return Effect.succeed(false);
    },
    readText: (filePath) => {
      const resolved = path.resolve(filePath);
      const content = normalized.get(resolved);
      if (content === undefined) {
        return new DoctorFsError({ path: resolved, message: "ENOENT" });
      }
      return Effect.succeed(content);
    },
    listDir: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const entries = new Set<string>();
      for (const fileKey of normalized.keys()) {
        if (fileKey.startsWith(prefix)) {
          const rest = fileKey.slice(prefix.length);
          const first = rest.split(path.sep)[0];
          if (first !== undefined && first.length > 0) entries.add(first);
        }
      }
      return Effect.succeed([...entries]);
    },
    readDirEntries: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const entryMap = new Map<string, boolean>();
      for (const fileKey of normalized.keys()) {
        if (fileKey.startsWith(prefix)) {
          const rest = fileKey.slice(prefix.length);
          const parts = rest.split(path.sep);
          const first = parts[0];
          if (first !== undefined && first.length > 0) {
            const isDir = parts.length > 1;
            const prev = entryMap.get(first);
            entryMap.set(first, prev === true || isDir);
          }
        }
      }
      return Effect.succeed(
        [...entryMap.entries()].map(([name, isDirectory]) => ({
          name,
          isDirectory,
          isSymbolicLink: false,
        })),
      );
    },
    resolve: (...segments) => path.resolve(...segments),
  });
}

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
  test("pure markdown parsers ignore fenced blocks and external URIs", () => {
    const md = [
      "See [ADR](docs/adr/0001.md#top) and [Web](https://example.com) and `inline [Fake](missing.md)`.",
      "Run `bun run verify` and `bun run <placeholder>`.",
      "```md",
      "[Ignored](does-not-exist.md)",
      "`bun run phantom-in-fence`",
      "```",
    ].join("\n");

    expect(stripCodeFences(md)).not.toContain("does-not-exist.md");
    expect(extractMarkdownLinks(md)).toEqual(["docs/adr/0001.md#top"]);
    expect(extractBacktickScripts(md)).toEqual(["verify"]);
    expect(
      parseYamlFrontmatter(
        "---\nsource: vendor\ncaptured_at: 2026-11-29\n---\n",
      ),
    ).toEqual({ source: "vendor", captured_at: "2026-11-29" });
  });

  test("clean 4-class repository passes with zero errors and warnings", () =>
    Effect.runPromise(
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
    ));

  test("detects AGENTS.md byte budget overflow and missing package scripts", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const root = "/virtual/oversized";
        const findings = yield* inspectRepoDocs(root, { maxAgentsBytes: 200 });
        const codes = findings.map((f) => f.code);
        expect(codes).toContain("docs-agents-size");
        expect(codes).toContain("docs-missing-script");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/oversized"),
            "/virtual/oversized/AGENTS.md": `${"x".repeat(250)}\nRun \`bun run nonexistent-script\`.\n`,
          }),
        ),
      ),
    ));

  test("detects disallowed docs/wiki, research/plan WIP docs, root docs files, and verify feature shadows", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const root = "/virtual/messy";
        const findings = yield* inspectRepoDocs(root);
        const byCode = new Map(findings.map((f) => [f.code, f]));
        expect(byCode.has("docs-disallowed-wiki")).toBe(true);
        expect(byCode.has("docs-wip-research-file")).toBe(true);
        expect(byCode.has("docs-taxonomy-root-file")).toBe(true);
        expect(byCode.has("docs-shadow-verify-feature")).toBe(true);
        expect(byCode.has("docs-taxonomy-unknown-subdir")).toBe(true);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            ...makeClean4ClassRepo("/virtual/messy"),
            "/virtual/messy/docs/wiki/notes.md": "# Wiki\n",
            "/virtual/messy/docs/billing-research.md": "# Research\n",
            "/virtual/messy/docs/operations.md": "# Ops\n",
            "/virtual/messy/docs/invoices.md": "# Shadow\n",
            "/virtual/messy/docs/misc/foo.md": "# Unknown subdir\n",
          }),
        ),
      ),
    ));

  test("detects broken links, orphan docs, orphan verify features, and missing reference metadata", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const root = "/virtual/broken";
        const findings = yield* inspectRepoDocs(root);
        const codes = new Set(findings.map((f) => f.code));
        expect(codes.has("docs-broken-link")).toBe(true);
        expect(codes.has("docs-orphan-file")).toBe(true);
        expect(codes.has("docs-orphan-feature-file")).toBe(true);
        expect(codes.has("docs-reference-missing-metadata")).toBe(true);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/virtual/broken/AGENTS.md":
              "# Broken\n\nSee [Missing](docs/adr/nope.md) and [Ref](docs/reference/untagged.md).\n",
            "/virtual/broken/docs/adr/0001-orphan.md": "# Orphan ADR\n",
            "/virtual/broken/docs/reference/untagged.md": "# No frontmatter\n",
            "/virtual/broken/.agents/skills/verify-app/SKILL.md":
              "---\nname: verify-app\ndescription: Verify\n---\n",
            "/virtual/broken/.agents/skills/verify-app/features/README.md":
              "# Features\n\n- [A](a.md)\n",
            "/virtual/broken/.agents/skills/verify-app/features/a.md": "# A\n",
            "/virtual/broken/.agents/skills/verify-app/features/unlinked.md":
              "# Unlinked\n",
          }),
        ),
      ),
    ));

  test("validates .effect-docs.json strictly and rejects excess properties", () =>
    Effect.runPromise(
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
    ));

  test("honors allowPublicGuides and works on non-JS repos without package.json", () =>
    Effect.runPromise(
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
    ));

  test("CLI `effect-doctor docs --strict --json` runs end-to-end on real disk fixture", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "effect-doctor-docs-cli-"),
    );
    try {
      const files = makeClean4ClassRepo(tmpDir);
      for (const [fullPath, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content, "utf8");
      }

      const binPath = path.resolve(import.meta.dir, "../src/bin.ts");
      const proc = Bun.spawn(
        ["bun", binPath, "docs", "--strict", "--json", tmpDir],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      expect(exitCode).toBe(0);
      const parsed: unknown = JSON.parse(stdout);
      expect(parsed).toMatchObject({ totalErrors: 0, totalWarnings: 0 });

      // Unknown flag fails closed with exit code 2
      const badProc = Bun.spawn(["bun", binPath, "docs", "--bogus-flag"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await badProc.exited).toBe(2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
