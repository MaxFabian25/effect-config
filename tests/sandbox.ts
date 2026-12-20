import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const BIN = path.resolve(import.meta.dirname, "../src/bin.ts");

export interface Ran {
  readonly exitCode: number;
  readonly output: string;
}

/** A temporary folder with files, Git and the command under test. */
export class Sandbox implements Disposable {
  readonly root: string;
  /** Git and GitHub Actions read nothing from the computer that runs this. */
  readonly env: Readonly<Record<string, string>> = {
    PATH: process.env["PATH"] ?? "",
    HOME: os.tmpdir(),
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };

  constructor(files: Readonly<Record<string, string>>) {
    this.root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "effect-config-sandbox-")),
    );
    this.write(files);
  }

  write(files: Readonly<Record<string, string>>): void {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(this.root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
  }

  read(file: string): string {
    const target = path.join(this.root, file);
    return fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  }

  run(
    command: ReadonlyArray<string>,
    env: Readonly<Record<string, string>> = {},
  ): Ran {
    const [program = "", ...args] = command;
    const ran = spawnSync(program, args, {
      cwd: this.root,
      encoding: "utf8",
      env: { ...this.env, ...env },
    });
    return { exitCode: ran.status ?? -1, output: `${ran.stdout}${ran.stderr}` };
  }

  cli(
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>> = {},
  ): Ran {
    return this.run([process.execPath, "--no-env-file", BIN, ...args], env);
  }

  git(...args: ReadonlyArray<string>): string {
    const ran = this.run(["git", ...args]);
    if (ran.exitCode !== 0) throw new Error(`git ${args[0]}: ${ran.output}`);
    return ran.output.trim();
  }

  commit(): string {
    if (!fs.existsSync(path.join(this.root, ".git"))) {
      this.git("init", "-q", "-b", "main");
    }
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", "change");
    return this.git("rev-parse", "HEAD");
  }

  /**
   * Checks out the merge that GitHub makes of a pull request with `files` and
   * without `removed`, and returns what a job for that pull request finds in its environment.
   */
  pullRequest(
    files: Readonly<Record<string, string>>,
    removed: ReadonlyArray<string> = [],
  ): Readonly<Record<string, string>> {
    this.git("switch", "-q", "-c", "topic");
    this.write(files);
    for (const file of removed) fs.rmSync(path.join(this.root, file));
    const sha = this.commit();
    this.git("switch", "-q", "main");
    this.git("merge", "-q", "--no-ff", "--no-edit", "topic");
    const event = path.join(this.root, ".git", "event.json");
    fs.writeFileSync(
      event,
      JSON.stringify({ pull_request: { head: { sha } } }),
    );
    return {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    };
  }

  [Symbol.dispose](): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}
