import type { SpawnOptions } from "node:child_process";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";

// Stop at the CLI's hand-off, before it can run the compiler or linter.
function capture(
  command: string,
  argv?: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): never {
  writeFileSync(1, JSON.stringify({ command, argv, env }));
  process.exit(0);
}

process.execve = capture;
// The CLI uses spawn on Windows.
Object.defineProperty(childProcess, "spawn", {
  value(command: string, args: ReadonlyArray<string>, options: SpawnOptions) {
    capture(command, [command, ...args], options.env);
  },
});
