import { describe, expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

interface LeakRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly fix: string;
}

const HOME_PATH_FIX =
  "write a repository-relative path or a placeholder such as `<repo>/`";
const SECRET_FIX =
  "replace it with a placeholder such as `<token>` and rotate the leaked secret";

const LEAK_RULES: ReadonlyArray<LeakRule> = [
  {
    name: "home-folder path",
    // A word before `/home/` is a URL path such as `example.org/en/home/`;
    // `user`, `me`, `runner` and `example` are placeholder or CI account names.
    pattern:
      /(?<![\w.-])(?:\/Users|\/home|[A-Za-z]:[\\/]Users)[\\/](?!(?:user|username|me|runner|example)[\\/])[\w.-]+[\\/]|(?<![\w.-])~\/[\w.-]+\//u,
    fix: HOME_PATH_FIX,
  },
  {
    name: "GitHub token",
    pattern: /\bgh[opsur]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/u,
    fix: SECRET_FIX,
  },
  {
    name: "API key",
    pattern:
      /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bnpm_[A-Za-z0-9]{36}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
    fix: SECRET_FIX,
  },
  {
    name: "private key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
    fix: SECRET_FIX,
  },
];

function findLeaks(file: string, text: string): ReadonlyArray<string> {
  const leaks: Array<string> = [];
  text.split("\n").forEach((line, index) => {
    for (const rule of LEAK_RULES) {
      if (rule.pattern.test(line)) {
        leaks.push(
          `${file}:${index + 1}: ${rule.name}. This repository is public: ${rule.fix}.`,
        );
      }
    }
  });
  return leaks;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

async function scanTrackedFiles(root: string): Promise<ReadonlyArray<string>> {
  const leaks: Array<string> = [];
  const deleted = new Set(git(root, "ls-files", "--deleted", "-z").split("\0"));
  for (const file of git(root, "ls-files", "-z").split("\0")) {
    if (!file || deleted.has(file)) continue;
    const text = await fs.readFile(path.join(root, file), "utf8");
    if (!text.includes("\0")) leaks.push(...findLeaks(file, text));
  }
  return leaks;
}

describe("public-clean", () => {
  test("tracked files hold no home-folder paths or secrets", async () => {
    expect(await scanTrackedFiles(ROOT)).toEqual([]);
  });

  test("checks working files before and after staging a rename", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "public-clean-"));
    try {
      git(root, "init", "-q");
      const original = path.join(root, "old.md");
      const other = path.join(root, "other.md");
      await fs.writeFile(original, "portable");
      await fs.writeFile(other, "portable");
      git(root, "add", "old.md", "other.md");

      const renamed = path.join(root, "renamed.md");
      await fs.rename(original, renamed);
      const sample = ["/home", "/alice/src"].join("");
      await fs.writeFile(other, sample);
      await fs.writeFile(renamed, sample);
      const issue = `1: home-folder path. This repository is public: ${HOME_PATH_FIX}.`;
      expect(await scanTrackedFiles(root)).toEqual([`other.md:${issue}`]);
      git(root, "add", "-A");
      expect(await scanTrackedFiles(root)).toEqual([
        `other.md:${issue}`,
        `renamed.md:${issue}`,
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("the scanner flags each leak kind", () => {
    const samples = [
      ["/", "Users", "/alice/src/app"].join(""),
      ["C:", "\\Users", "\\alice\\app"].join(""),
      ["~", "/src/private-app/x"].join(""),
      ["gh", "p_", "a".repeat(36)].join(""),
      ["github", "_pat_", "a".repeat(30)].join(""),
      ["sk-", "ant-", "a".repeat(30)].join(""),
      ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join(""),
    ];
    for (const sample of samples) {
      expect(findLeaks("sample", sample)).toHaveLength(1);
    }
    const clean = [
      "src/doctor.ts and ./node_modules/x",
      ["http://example.org/en/ho", "me/tables/a.html"].join(""),
      ['path.parse("', "/home", '/user/file.txt")'].join(""),
    ];
    for (const sample of clean) {
      expect(findLeaks("sample", sample)).toEqual([]);
    }
  });
});
