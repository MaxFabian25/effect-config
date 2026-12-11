import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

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

async function trackedFiles(): Promise<ReadonlyArray<string>> {
  const proc = Bun.spawn(["git", "ls-files", "-z"], {
    cwd: ROOT,
    stdout: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error("git ls-files failed");
  return out.split("\0").filter((file) => file.length > 0);
}

describe("public-clean", () => {
  test("tracked files hold no home-folder paths or secrets", async () => {
    const leaks: Array<string> = [];
    for (const file of await trackedFiles()) {
      const text = await fs.readFile(path.join(ROOT, file), "utf8");
      if (!text.includes("\0")) leaks.push(...findLeaks(file, text));
    }
    expect(leaks).toEqual([]);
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
