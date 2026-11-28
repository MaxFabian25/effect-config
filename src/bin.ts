#!/usr/bin/env bun
import { Console, Effect, Layer } from "effect";
import {
  DoctorFileSystem,
  formatReport,
  inspectRepositories,
} from "./doctor.ts";
import { DoctorGitHub } from "./github.ts";

interface CliArgs {
  readonly json: boolean;
  readonly strict: boolean;
  readonly github: boolean;
  readonly help: boolean;
  readonly dirs: ReadonlyArray<string>;
}

function parseCliArgs(argv: ReadonlyArray<string>): CliArgs {
  let json = false;
  let strict = false;
  let github = false;
  let help = false;
  const dirs: Array<string> = [];

  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--github") {
      github = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      dirs.push(arg);
    }
  }

  return { json, strict, github, help, dirs };
}

const USAGE = [
  "Usage: effect-doctor [options] [dir...]",
  "",
  "Inspect one or more TypeScript / Effect 4 repositories for configuration, CI, and pin drift.",
  "",
  "Options:",
  "  --json     Output machine-readable JSON",
  "  --strict   Exit with code 1 when warnings are present",
  "  --github   Audit GitHub branch rulesets and required status checks via gh CLI",
  "  -h, --help Show this help message",
].join("\n");

const runCli = Effect.fn("effect-doctor")(function* (args: CliArgs) {
  if (args.help) {
    yield* Console.log(USAGE);
    return 0;
  }

  const report = yield* inspectRepositories(args.dirs, {
    strict: args.strict,
    github: args.github,
  });
  if (args.json) {
    yield* Console.log(JSON.stringify(report, null, 2));
  } else {
    yield* Console.log(formatReport(report));
  }
  return report.exitCode;
});

const parsed = parseCliArgs(process.argv.slice(2));
const runtimeLayer = Layer.merge(DoctorFileSystem.live, DoctorGitHub.live);
const exitCode = await Effect.runPromise(
  runCli(parsed).pipe(Effect.provide(runtimeLayer)),
);
process.exitCode = exitCode;
