#!/usr/bin/env bun
import { Console, Effect, Layer } from "effect";
import { inspectDocsRepositories } from "./docs.ts";
import {
  DoctorFileSystem,
  formatReport,
  inspectRepositories,
} from "./doctor.ts";
import { DoctorGitHub } from "./github.ts";

interface CliArgs {
  readonly command: "doctor" | "docs";
  readonly json: boolean;
  readonly strict: boolean;
  readonly github: boolean;
  readonly docs: boolean;
  readonly allowPublicGuides: boolean;
  readonly maxAgentsBytes: number | undefined;
  readonly help: boolean;
  readonly error: string | undefined;
  readonly dirs: ReadonlyArray<string>;
}

function parseCliArgs(argv: ReadonlyArray<string>): CliArgs {
  let command: "doctor" | "docs" = "doctor";
  let json = false;
  let strict = false;
  let github = false;
  let docs = false;
  let allowPublicGuides = false;
  let maxAgentsBytes: number | undefined;
  let help = false;
  let error: string | undefined;
  const dirs: Array<string> = [];

  let i = 0;
  if (argv[0] === "docs") {
    command = "docs";
    i = 1;
  }

  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--github") {
      github = true;
    } else if (arg === "--docs") {
      docs = true;
    } else if (arg === "--allow-public-guides") {
      allowPublicGuides = true;
    } else if (arg === "--max-agents-bytes") {
      const next = argv[i + 1];
      const parsedNum =
        next !== undefined && /^[1-9]\d*$/u.test(next)
          ? Number(next)
          : Number.NaN;
      if (!Number.isSafeInteger(parsedNum) || parsedNum <= 0) {
        error = `--max-agents-bytes requires a positive integer (got ${next ?? "nothing"}).`;
        break;
      }
      maxAgentsBytes = parsedNum;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined) dirs.push(rest);
      }
      break;
    } else if (arg.startsWith("-")) {
      error = `Unknown option: ${arg}`;
      break;
    } else {
      dirs.push(arg);
    }
    i += 1;
  }

  return {
    command,
    json,
    strict,
    github,
    docs,
    allowPublicGuides,
    maxAgentsBytes,
    help,
    error,
    dirs,
  };
}

const USAGE = [
  "Usage:",
  "  effect-doctor [options] [dir...]",
  "  effect-doctor docs [options] [dir...]",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, and verify-* feature maps (works on any repo)",
  "",
  "Options:",
  "  --docs                   Also run Markdown doc checks alongside TypeScript/Effect checks",
  "  --json                   Output machine-readable JSON",
  "  --strict                 Exit with code 1 when warnings are present",
  "  --github                 Audit GitHub branch rulesets and required status checks via gh CLI",
  "  --max-agents-bytes <N>   Override AGENTS.md byte budget (default: 6144)",
  "  --allow-public-guides    Allow docs/guide/ for public Diátaxis documentation",
  "  -h, --help               Show this help message",
].join("\n");

const runCli = Effect.fn("effect-doctor")(function* (args: CliArgs) {
  if (args.help) {
    yield* Console.log(USAGE);
    return 0;
  }

  if (args.error !== undefined) {
    yield* Console.error(`Error: ${args.error}\n\n${USAGE}`);
    return 2;
  }

  const report =
    args.command === "docs"
      ? yield* inspectDocsRepositories(args.dirs, {
          strict: args.strict,
          maxAgentsBytes: args.maxAgentsBytes,
          allowPublicGuides: args.allowPublicGuides,
        })
      : yield* inspectRepositories(args.dirs, {
          strict: args.strict,
          github: args.github,
          docs: args.docs,
          maxAgentsBytes: args.maxAgentsBytes,
          allowPublicGuides: args.allowPublicGuides,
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
