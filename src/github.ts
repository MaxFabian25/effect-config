import { spawn } from "node:child_process";
import { Context, Effect, Layer, Predicate, Result, Schema } from "effect";
import { parseJsonc } from "./jsonc.ts";

export interface GitHubRepoRef {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

export interface GitHubProtectionState {
  readonly defaultBranch: string;
  readonly hasProtectionOrRuleset: boolean;
  readonly requiresPullRequest: boolean;
  readonly requiredStatusChecks: ReadonlyArray<string>;
  readonly note?: string | undefined;
}

export class DoctorGitHubError extends Schema.TaggedError<
  DoctorGitHubError,
  { readonly brand: unique symbol }
>()("DoctorGitHubError", {
  repo: Schema.String,
  message: Schema.String,
}) {}

export class DoctorGitHub extends Context.Service<
  DoctorGitHub,
  {
    readonly inspectDefaultBranchProtection: (
      target: GitHubRepoRef,
    ) => Effect.Effect<GitHubProtectionState, DoctorGitHubError>;
  }
>()("effect-config/github/DoctorGitHub") {
  static readonly live = Layer.succeed(
    DoctorGitHub,
    DoctorGitHub.of({
      inspectDefaultBranchProtection: (target) => inspectGitHubViaGh(target),
    }),
  );
}

const HTTPS_REPO_RE =
  /^(?:git\+)?https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u;
const SSH_REPO_RE = /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u;

export function parseGitHubRepositoryUrl(
  rawUrl: string,
): GitHubRepoRef | undefined {
  const trimmed = rawUrl.trim();
  const httpsMatch = HTTPS_REPO_RE.exec(trimmed);
  if (httpsMatch !== null) {
    const host = httpsMatch[1];
    const owner = httpsMatch[2];
    const repo = httpsMatch[3];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  const sshMatch = SSH_REPO_RE.exec(trimmed);
  if (sshMatch !== null) {
    const host = sshMatch[1];
    const owner = sshMatch[2];
    const repo = sshMatch[3];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

const runGhApi = Effect.fn("runGhApi")(function* (
  host: string,
  endpoint: string,
) {
  return yield* Effect.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers<{
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
      }>();
      const args =
        host === "github.com"
          ? ["api", endpoint]
          : ["api", "--hostname", host, endpoint];
      const proc = spawn("gh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal,
      });
      const outChunks: Array<Buffer> = [];
      const errChunks: Array<Buffer> = [];
      proc.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
      proc.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      proc.once("error", reject);
      proc.once("close", (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
      return promise;
    },
    catch: (error) =>
      new DoctorGitHubError({
        repo: endpoint,
        message: error instanceof Error ? error.message : String(error),
      }),
  });
});

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const parsed = parseJsonc(text);
  if (Result.isFailure(parsed) || !isRecord(parsed.success)) {
    return undefined;
  }
  return parsed.success;
}

function parseJsonArray(text: string): ReadonlyArray<unknown> | undefined {
  const parsed = parseJsonc(text);
  if (Result.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return undefined;
  }
  const items: Array<unknown> = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}

const inspectGitHubViaGh = Effect.fn("inspectGitHubViaGh")(function* (
  target: GitHubRepoRef,
) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError({
      repo: repoSlug,
      message:
        repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`,
    });
  }
  const repoObj = parseJsonObject(repoRes.stdout);
  const defaultBranch =
    repoObj !== undefined && Predicate.isString(repoObj.default_branch)
      ? repoObj.default_branch
      : "main";

  let hasProtectionOrRuleset = false;
  let requiresPullRequest = false;
  const requiredChecks = new Set<string>();
  let note: string | undefined;

  const protRes = yield* runGhApi(
    target.host,
    `repos/${repoSlug}/branches/${defaultBranch}/protection`,
  );
  if (protRes.exitCode === 0) {
    const protObj = parseJsonObject(protRes.stdout);
    if (protObj !== undefined) {
      hasProtectionOrRuleset = true;
      if (isRecord(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord(protObj.required_status_checks)) {
        const contexts = protObj.required_status_checks.contexts;
        if (Array.isArray(contexts)) {
          for (const ctx of contexts) {
            if (Predicate.isString(ctx)) requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord(entry) && Predicate.isString(entry.context)) {
              requiredChecks.add(entry.context);
            }
          }
        }
      }
    }
  }

  const rulesetsRes = yield* runGhApi(
    target.host,
    `repos/${repoSlug}/rulesets`,
  );
  if (rulesetsRes.exitCode === 0) {
    const summaries = parseJsonArray(rulesetsRes.stdout) ?? [];
    for (const summary of summaries) {
      if (!isRecord(summary)) continue;
      if (summary.enforcement !== "active") continue;
      if (summary.target !== "branch") continue;
      const id = summary.id;
      if (!Predicate.isNumber(id)) continue;

      const detailRes = yield* runGhApi(
        target.host,
        `repos/${repoSlug}/rulesets/${String(id)}`,
      );
      if (detailRes.exitCode !== 0) continue;
      const detail = parseJsonObject(detailRes.stdout);
      if (detail === undefined) continue;
      hasProtectionOrRuleset = true;

      const rules = Array.isArray(detail.rules) ? detail.rules : [];
      for (const rule of rules) {
        if (!isRecord(rule)) continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (
          rule.type === "required_status_checks" &&
          isRecord(rule.parameters)
        ) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord(entry) && Predicate.isString(entry.context)) {
                requiredChecks.add(entry.context);
              }
            }
          }
        }
      }
    }
  } else if (rulesetsRes.stderr.includes("403")) {
    note =
      "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository).";
  }

  return {
    defaultBranch,
    hasProtectionOrRuleset,
    requiresPullRequest,
    requiredStatusChecks: [...requiredChecks],
    note,
  } satisfies GitHubProtectionState;
});

const TS_JOB_NAME_RE = /\b(typescript|effect|verify|check|lint)\b/iu;

export function findMissingTypeScriptStatusChecks(
  state: GitHubProtectionState,
  workflowJobNames: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (
    state.requiredStatusChecks.length === 0 ||
    workflowJobNames.length === 0
  ) {
    return [];
  }
  const requiredLower = new Set(
    state.requiredStatusChecks.map((name) => name.toLowerCase()),
  );
  const missing: Array<string> = [];
  for (const jobName of workflowJobNames) {
    if (
      TS_JOB_NAME_RE.test(jobName) &&
      !requiredLower.has(jobName.toLowerCase())
    ) {
      missing.push(jobName);
    }
  }
  return missing;
}
