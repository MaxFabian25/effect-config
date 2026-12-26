import { spawn } from "node:child_process";
import { Context, Effect, Layer, Result, Schema } from "effect";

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
  /** GitHub's HTTP status, where it gave one. */
  status: Schema.optional(Schema.Finite),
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

const REPO_URL_RES: ReadonlyArray<RegExp> = [
  /^(?:git\+)?https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^(?:git\+)?ssh:\/\/git@([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u,
];
/** npm's short form, `github:owner/name` or `owner/name`. */
const SHORT_REPO_RE = /^(?:github:)?(\w[\w-]*)\/([\w.-]+)$/u;

export function parseGitHubRepositoryUrl(
  rawUrl: string,
): GitHubRepoRef | undefined {
  const trimmed = rawUrl.trim().replace(SHORT_REPO_RE, "git@github.com:$1/$2");
  for (const pattern of REPO_URL_RES) {
    const [, host, owner, repo] = pattern.exec(trimmed) ?? [];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  return undefined;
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

/** The status in the last line that `gh` prints, such as `gh: Not Found (HTTP 404)`. */
const HTTP_STATUS_RE = /\(HTTP (\d{3})\)/u;

/** GitHub's answer in the form of `schema`. Anything else is an error. */
const request = Effect.fn("request")(function* <A>(
  host: string,
  endpoint: string,
  schema: Schema.Codec<A, unknown>,
) {
  const { exitCode, stdout, stderr } = yield* runGhApi(host, endpoint);
  if (exitCode !== 0) {
    const status = HTTP_STATUS_RE.exec(stderr)?.[1];
    return yield* new DoctorGitHubError({
      repo: endpoint,
      message: stderr.trim() || `gh api exited ${String(exitCode)}`,
      status: status === undefined ? undefined : Number(status),
    });
  }
  // oxlint-disable-next-line anti-slop/require-excess-property-error -- GitHub's answers have many more fields
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(stdout).pipe(
    Effect.mapError(
      (error) =>
        new DoctorGitHubError({
          repo: endpoint,
          message: `unexpected answer from ${endpoint}: ${error.message}`,
        }),
    ),
  );
});

const Checks = Schema.Array(Schema.Struct({ context: Schema.String }));
const StatusChecks = Schema.Struct({
  contexts: Schema.optional(Schema.Array(Schema.String)),
  checks: Schema.optional(Checks),
});
const Repository = Schema.Struct({ default_branch: Schema.String });
const Protection = Schema.Struct({
  required_pull_request_reviews: Schema.optional(Schema.Unknown),
  required_status_checks: Schema.optional(StatusChecks),
});
/** What anyone who can read the repository sees of the classic protection. */
const Branch = Schema.Struct({
  protection: Schema.Struct({
    enabled: Schema.Boolean,
    required_status_checks: Schema.optional(StatusChecks),
  }),
});
const Rules = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    parameters: Schema.optional(
      Schema.Struct({ required_status_checks: Schema.optional(Checks) }),
    ),
  }),
);

const listChecks = (
  required: typeof StatusChecks.Type | undefined,
): ReadonlyArray<string> => [
  ...(required?.contexts ?? []),
  ...(required?.checks ?? []).map(({ context }) => context),
];

/** GitHub sells protection of private repositories. A full rate limit is a 403, too. */
const isPlanLimit = (error: DoctorGitHubError): boolean =>
  error.status === 403 && /upgrade to github/iu.test(error.message);

interface Classic {
  readonly isProtected: boolean;
  /** Undefined where only an administrator can tell. */
  readonly requiresPullRequest: boolean | undefined;
  readonly checks: ReadonlyArray<string>;
}
const NO_CLASSIC: Classic = {
  isProtected: false,
  requiresPullRequest: false,
  checks: [],
};

const readClassicProtection = Effect.fn("readClassicProtection")(function* (
  host: string,
  branchPath: string,
): Effect.fn.Return<Classic, DoctorGitHubError> {
  const read = yield* Effect.result(
    request(host, `${branchPath}/protection`, Protection),
  );
  if (Result.isSuccess(read)) {
    const protection = read.success;
    return {
      isProtected: true,
      requiresPullRequest:
        protection.required_pull_request_reviews !== undefined,
      checks: listChecks(protection.required_status_checks),
    };
  }
  const error = read.failure;
  if (error.status === 404 && error.message.includes("Branch not protected")) {
    return NO_CLASSIC;
  }
  if (isPlanLimit(error)) return NO_CLASSIC;
  if (error.status !== 403 && error.status !== 404) return yield* error;
  const { protection } = yield* request(host, branchPath, Branch);
  return protection.enabled
    ? {
        isProtected: true,
        requiresPullRequest: undefined,
        checks: listChecks(protection.required_status_checks),
      }
    : NO_CLASSIC;
});

const RULES_PER_PAGE = 100;

/** The active rules for one branch, or undefined where the plan has none. */
const readRules = Effect.fn("readRules")(function* (
  host: string,
  rulesPath: string,
) {
  const rules: Array<(typeof Rules.Type)[number]> = [];
  for (let page = 1; ; page += 1) {
    const read = yield* Effect.result(
      request(
        host,
        `${rulesPath}?per_page=${String(RULES_PER_PAGE)}&page=${String(page)}`,
        Rules,
      ),
    );
    if (Result.isFailure(read)) {
      if (isPlanLimit(read.failure)) return undefined;
      return yield* read.failure;
    }
    rules.push(...read.success);
    if (read.success.length < RULES_PER_PAGE) return rules;
  }
});

const inspectGitHubViaGh = Effect.fn("inspectGitHubViaGh")(function* (
  target: GitHubRepoRef,
) {
  const repoPath = `repos/${target.owner}/${target.repo}`;
  const { default_branch: defaultBranch } = yield* request(
    target.host,
    repoPath,
    Repository,
  );
  const branch = encodeURIComponent(defaultBranch);
  const [classic, found] = yield* Effect.all(
    [
      readClassicProtection(target.host, `${repoPath}/branches/${branch}`),
      readRules(target.host, `${repoPath}/rules/branches/${branch}`),
    ],
    { concurrency: 2 },
  );
  const rules = found ?? [];
  const requiresPullRequest =
    rules.some(({ type }) => type === "pull_request") ||
    classic.requiresPullRequest;
  if (requiresPullRequest === undefined) {
    return yield* new DoctorGitHubError({
      repo: repoPath,
      message: `only an administrator can see whether the classic protection of \`${defaultBranch}\` requires pull requests`,
    });
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset: classic.isProtected || rules.length > 0,
    requiresPullRequest,
    requiredStatusChecks: [
      ...new Set([
        ...classic.checks,
        ...rules.flatMap(({ type, parameters }) =>
          type === "required_status_checks"
            ? (parameters?.required_status_checks ?? []).map(
                ({ context }) => context,
              )
            : [],
        ),
      ]),
    ],
    note:
      found === undefined
        ? "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository)."
        : undefined,
  } satisfies GitHubProtectionState;
});

const TS_JOB_NAME_RE = /\b(typescript|effect|verify|check|lint)\b/iu;

/** Whether a check has this name, in which each `?` stands for any text. */
function fitsName(check: string, name: string): boolean {
  const text = check.toLowerCase();
  const [first = "", ...parts] = name.toLowerCase().split("?");
  const last = parts.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/**
 * The names of TypeScript checks that GitHub doesn't require. A name can have a
 * `?` in place of a part that nobody can tell.
 */
export function findMissingTypeScriptStatusChecks(
  state: GitHubProtectionState,
  checkNames: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (state.requiredStatusChecks.length === 0) return [];
  return checkNames.filter(
    (name) =>
      TS_JOB_NAME_RE.test(name) &&
      !state.requiredStatusChecks.some((check) => fitsName(check, name)),
  );
}
