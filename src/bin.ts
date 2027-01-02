#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { Console, Effect, Layer, Result } from "effect";
import type { AuditError } from "./audit.ts";
import { LEVELS, runAudit } from "./audit.ts";
import {
  formatBoundaryAuditReport,
  inspectBoundaryRepositories,
} from "./boundaries.ts";
import { runChecks } from "./checks.ts";
import type { CiError, Place } from "./ci.ts";
import { inspectDocsRepositories } from "./docs.ts";
import {
  DoctorFileSystem,
  formatReport,
  inspectRepositories,
} from "./doctor.ts";
import { runBundledEffectTsgo } from "./effect-tsgo-env.ts";
import { DoctorGitHub } from "./github.ts";
import { runModuleBoundariesCli } from "./module-boundaries.ts";
import type { LimitsError } from "./limits-command.ts";
import { runLimits } from "./limits-command.ts";
import type { RatchetError } from "./ratchet.ts";
import { runRatchet } from "./ratchet.ts";
import { runTests } from "./tests.ts";

type Command = "doctor" | "docs" | "boundaries";

/** The flags that do something for each command. The doctor uses all of them. */
const FLAGS: Readonly<Record<Command, ReadonlyArray<string>>> = {
  doctor: [
    "--json",
    "--strict",
    "--github",
    "--docs",
    "--max-agents-bytes",
    "--allow-public-guides",
  ],
  docs: ["--json", "--strict", "--max-agents-bytes", "--allow-public-guides"],
  boundaries: ["--json", "--strict"],
};

interface CliArgs {
  readonly command: Command;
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
  let command: Command = "doctor";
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
  } else if (argv[0] === "boundaries") {
    command = "boundaries";
    i = 1;
  }

  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (FLAGS.doctor.includes(arg) && !FLAGS[command].includes(arg)) {
      error = `\`effect-config ${command}\` doesn't use ${arg}, only ${FLAGS[command].join(", ")}.`;
      break;
    }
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

  const docsFlag = allowPublicGuides
    ? "--allow-public-guides"
    : maxAgentsBytes === undefined
      ? undefined
      : "--max-agents-bytes";
  if (command === "doctor" && !docs && docsFlag !== undefined) {
    error ??= `Without --docs, \`effect-config\` doesn't use ${docsFlag}.`;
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
  "  effect-config [--json] [--strict] [--github] [--docs [--max-agents-bytes <N>] [--allow-public-guides]] [dir...]",
  "  effect-config docs [--json] [--strict] [--max-agents-bytes <N>] [--allow-public-guides] [dir...]",
  "  effect-config boundaries [--json] [--strict] [dir...]",
  "  effect-config module-boundaries [options] [dir]",
  "  effect-config ratchet [--all]",
  "  effect-config limits [--base <revision>] [--head <commit>] [--refusals]",
  "  effect-config audit [--audit-level=<level>]",
  "  effect-config checks [--base <revision>] [--all] [--list]",
  "  effect-config tests [--base <revision>] [--all] [--list] [--part <name>]",
  "  effect-config tsgo <args...>",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift, boundary hygiene, module boundaries, or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, verify-* feature maps, repeated sentences, and pointers into temporary folders (works on any repo)",
  "  boundaries               Audit Effect boundary hygiene (raw JSON.parse, raw throws in Effect, manual Effect.run* in tests, Data.TaggedError, strict-boundaries preset)",
  "  module-boundaries        Check workspace entry-point encapsulation, package.json DAG seams, and circular dependencies with optional baseline ratchets",
  "  ratchet                  Fail when a change adds code that can fail without being an Effect (--all counts it in every file)",
  "  limits                   Fail when a change adds a limit without its reason to the texts for agents that .effect-limits.json names (--refusals lists the earlier refusals)",
  "  audit                    Fail when a change brings in a package with a published security notice (--audit-level is low, moderate, high or critical, default high)",
  "  checks                   Run the commands in .effect-checks.json whose paths a change touches",
  "  tests                    Run the test files in .effect-tests.json that a change can affect and that have not passed yet",
  "  tsgo                     Run the bundled @effect/tsgo CLI with effect-config's bundled toolchain on NODE_PATH",
  "",
  "Options (each command refuses those that it doesn't use):",
  "  --docs                   Also run Markdown doc checks alongside TypeScript/Effect checks",
  "  --json                   Output machine-readable JSON",
  "  --strict                 Exit with code 1 when warnings or findings are present",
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

  if (args.command === "boundaries") {
    const boundaryReport = yield* inspectBoundaryRepositories(args.dirs, {
      strict: args.strict,
    }).pipe(
      Effect.catchTag("BoundaryAuditError", (error) =>
        Effect.as(Console.error(`Error: ${error.message}`), undefined),
      ),
    );
    if (boundaryReport === undefined) return 2;
    if (args.json) {
      yield* Console.log(JSON.stringify(boundaryReport, null, 2));
    } else {
      yield* Console.log(formatBoundaryAuditReport(boundaryReport));
    }
    return boundaryReport.exitCode;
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

const usageError = (message: string) =>
  Effect.as(Console.error(`Error: ${message}\n\n${USAGE}`), 2);

/** `effect-config checks` or `effect-config tests`, or undefined for another command. */
function checksCommand(
  argv: ReadonlyArray<string>,
): Effect.Effect<number, CiError> | undefined {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h")) return undefined;
  const run = { checks: runChecks, tests: runTests }[name ?? ""];
  if (run === undefined) return undefined;
  const place: Place = { cwd: process.cwd(), env: process.env };
  const parsed = Result.try(() =>
    parseArgs({
      args,
      options: {
        base: { type: "string" },
        all: { type: "boolean", default: false },
        list: { type: "boolean", default: false },
        part: { type: "string", multiple: true, default: [] },
      },
    }),
  );
  if (Result.isFailure(parsed)) return usageError(String(parsed.failure));
  const { all, base, list, part } = parsed.success.values;
  if (part.length > 0 && name === "checks") {
    return usageError("checks has no --part");
  }
  return part.length > 1
    ? usageError("tests takes one --part")
    : run(place, { all, base, list, part: part[0] });
}

/** `effect-config ratchet`, or undefined for another command. */
function ratchetCommand(
  argv: ReadonlyArray<string>,
): Effect.Effect<number, RatchetError> | undefined {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h")) return undefined;
  if (name !== "ratchet") return undefined;
  const parsed = Result.try(() =>
    parseArgs({ args, options: { all: { type: "boolean", default: false } } }),
  );
  return Result.isSuccess(parsed)
    ? runRatchet(
        { cwd: process.cwd(), env: process.env },
        parsed.success.values,
      )
    : usageError(String(parsed.failure));
}

/** `effect-config limits`, or undefined for another command. */
function limitsCommand(
  argv: ReadonlyArray<string>,
): Effect.Effect<number, LimitsError | RatchetError> | undefined {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h")) return undefined;
  if (name !== "limits") return undefined;
  return Effect.suspend(() => {
    const parsed = Result.try(() =>
      parseArgs({
        args,
        options: {
          base: { type: "string" },
          head: { type: "string" },
          refusals: { type: "boolean", default: false },
        },
      }),
    );
    if (Result.isFailure(parsed)) return usageError(String(parsed.failure));
    const { base, head, refusals } = parsed.success.values;
    return runLimits(
      { cwd: process.cwd(), env: process.env },
      { base, head, refusals },
    );
  });
}

/** `effect-config audit`, or undefined for another command. */
function auditCommand(
  argv: ReadonlyArray<string>,
): Effect.Effect<number, AuditError> | undefined {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h")) return undefined;
  if (name !== "audit") return undefined;
  return Effect.suspend(() => {
    const parsed = Result.try(() =>
      parseArgs({
        args,
        options: { "audit-level": { type: "string", default: "high" } },
      }),
    );
    if (Result.isFailure(parsed)) return usageError(String(parsed.failure));
    const given = parsed.success.values["audit-level"];
    const level = LEVELS.find((one) => one === given);
    return level === undefined
      ? usageError(`--audit-level can't be ${given}`)
      : runAudit({ cwd: process.cwd(), env: process.env }, { level });
  });
}

const argv = process.argv.slice(2);
if (argv[0] === "tsgo") {
  const currentEnv = process.env;
  process.exitCode = runBundledEffectTsgo({
    entryUrl: import.meta.url,
    args: argv.slice(1),
    env: currentEnv,
  });
} else if (argv[0] === "module-boundaries") {
  process.exitCode = await Effect.runPromise(
    runModuleBoundariesCli(argv.slice(1)).pipe(
      Effect.catch((error) =>
        Effect.as(Console.error(`Error: ${error.message}`), 2),
      ),
    ),
  );
} else {
  const command:
    | Effect.Effect<number, AuditError | CiError | LimitsError | RatchetError>
    | undefined =
    checksCommand(argv) ??
    ratchetCommand(argv) ??
    limitsCommand(argv) ??
    auditCommand(argv);
  const checks = command?.pipe(
    Effect.catch((error) =>
      Effect.as(Console.error(`Error: ${error.message}`), 2),
    ),
  );
  const runtimeLayer = Layer.merge(DoctorFileSystem.live, DoctorGitHub.live);
  process.exitCode =
    checks === undefined
      ? await Effect.runPromise(
          runCli(parseCliArgs(argv)).pipe(Effect.provide(runtimeLayer)),
        )
      : await Effect.runPromise(checks);
}
