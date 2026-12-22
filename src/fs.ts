import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Context, Effect, Layer, Match, Schema } from "effect";

export type Severity = "error" | "warn";

export interface Finding {
  readonly code: string;
  readonly severity: Severity;
  readonly message: string;
  readonly file?: string | undefined;
}

export interface RepoSummary {
  readonly path: string;
  readonly name: string;
  readonly effectVersion?: string | undefined;
  readonly findings: ReadonlyArray<Finding>;
  readonly errorCount: number;
  readonly warnCount: number;
}

export interface DoctorReport {
  readonly repos: ReadonlyArray<RepoSummary>;
  readonly crossRepoFindings: ReadonlyArray<Finding>;
  readonly totalErrors: number;
  readonly totalWarnings: number;
  readonly exitCode: number;
}

export interface DirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export class DoctorFsError extends Schema.TaggedError<
  DoctorFsError,
  { readonly brand: unique symbol }
>()("DoctorFsError", {
  path: Schema.String,
  message: Schema.String,
}) {}

// A Git hook sets these for its own repository, which may not be the one to list.
const GIT_LOCATION_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
]);
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !GIT_LOCATION_VARIABLES.has(name),
  ),
);

/** The files that Git tracks or would add, or undefined where it lists none. */
function listGitFiles(
  dirPath: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<string> | undefined> {
  const { promise, resolve, reject } = Promise.withResolvers<
    ReadonlyArray<string> | undefined
  >();
  const proc = spawn(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: dirPath,
      env: gitEnv,
      signal,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const chunks: Array<Buffer> = [];
  proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  proc.once("error", reject);
  proc.once("close", (code) => {
    const files = Buffer.concat(chunks).toString("utf8").split("\0");
    files.pop();
    resolve(code === 0 && files.length > 0 ? files : undefined);
  });
  return promise;
}

export class DoctorFileSystem extends Context.Service<
  DoctorFileSystem,
  {
    readonly exists: (filePath: string) => Effect.Effect<boolean>;
    readonly readText: (
      filePath: string,
    ) => Effect.Effect<string, DoctorFsError>;
    readonly listDir: (
      dirPath: string,
    ) => Effect.Effect<ReadonlyArray<string>, DoctorFsError>;
    readonly readDirEntries: (
      dirPath: string,
    ) => Effect.Effect<ReadonlyArray<DirEntry>, DoctorFsError>;
    /**
     * Paths below the folder that Git does not ignore, or undefined where Git
     * lists none, such as outside a repository.
     */
    readonly gitFiles: (
      dirPath: string,
    ) => Effect.Effect<ReadonlyArray<string> | undefined>;
    readonly resolve: (...segments: ReadonlyArray<string>) => string;
  }
>()("effect-config/fs/DoctorFileSystem") {
  static readonly live = Layer.succeed(
    DoctorFileSystem,
    DoctorFileSystem.of({
      exists: (filePath) =>
        Effect.tryPromise({
          // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- node:fs/promises fs.access has no AbortSignal parameter
          try: async () => {
            await fs.access(filePath);
            return true;
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false)),
      readText: (filePath) =>
        Effect.tryPromise({
          try: (signal) => fs.readFile(filePath, { encoding: "utf8", signal }),
          catch: (error) =>
            new DoctorFsError({
              path: filePath,
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
      listDir: (dirPath) =>
        Effect.tryPromise({
          // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- node:fs/promises fs.readdir has no AbortSignal parameter
          try: () => fs.readdir(dirPath),
          catch: (error) =>
            new DoctorFsError({
              path: dirPath,
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
      readDirEntries: (dirPath) =>
        Effect.tryPromise({
          // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- node:fs/promises fs.readdir has no AbortSignal parameter
          try: async () => {
            const entries = await fs.readdir(dirPath, { withFileTypes: true });
            return entries.map((entry) => ({
              name: entry.name,
              isDirectory: entry.isDirectory(),
              isSymbolicLink: entry.isSymbolicLink(),
            }));
          },
          catch: (error) =>
            new DoctorFsError({
              path: dirPath,
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
      gitFiles: (dirPath) =>
        Effect.tryPromise({
          try: (signal) => listGitFiles(dirPath, signal),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined)),
      resolve: (...segments) => path.resolve(...segments),
    }),
  );
}

function formatSeverityLabel(severity: Severity): string {
  return Match.value(severity).pipe(
    Match.when("error", () => "ERROR"),
    Match.when("warn", () => "WARN "),
    Match.exhaustive,
  );
}

export function formatReport(report: DoctorReport): string {
  const lines: Array<string> = [];

  for (const repo of report.repos) {
    const status =
      repo.errorCount > 0 ? "FAIL" : repo.warnCount > 0 ? "WARN" : "OK";
    const metaParts: Array<string> = [];
    if (repo.effectVersion !== undefined) {
      metaParts.push(`effect@${repo.effectVersion}`);
    }
    const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
    lines.push(`${status}  ${repo.name} (${repo.path})${metaSuffix}`);

    if (repo.findings.length === 0) {
      lines.push("  No issues found.");
    } else {
      for (const finding of repo.findings) {
        const fileTag = finding.file !== undefined ? ` (${finding.file})` : "";
        lines.push(
          `  ${formatSeverityLabel(finding.severity)} [${finding.code}]${fileTag}: ${finding.message}`,
        );
      }
    }
    lines.push("");
  }

  if (report.crossRepoFindings.length > 0) {
    lines.push("CROSS-REPO");
    for (const finding of report.crossRepoFindings) {
      lines.push(
        `  ${formatSeverityLabel(finding.severity)} [${finding.code}]: ${finding.message}`,
      );
    }
    lines.push("");
  }

  lines.push(
    `Summary: ${report.repos.length} repo(s), ${report.totalErrors} error(s), ${report.totalWarnings} warning(s).`,
  );

  return lines.join("\n");
}
