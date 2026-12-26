// src/github.ts
import { spawn } from "node:child_process";
import { Context, Effect, Layer, Result, Schema } from "effect";

class DoctorGitHubError extends Schema.TaggedError()("DoctorGitHubError", {
  repo: Schema.String,
  message: Schema.String,
  status: Schema.optional(Schema.Finite)
}) {
}

class DoctorGitHub extends Context.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer.succeed(DoctorGitHub, DoctorGitHub.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh(target)
  }));
}
var REPO_URL_RES = [
  /^(?:git\+)?https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^(?:git\+)?ssh:\/\/git@([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u
];
var SHORT_REPO_RE = /^(?:github:)?(\w[\w-]*)\/([\w.-]+)$/u;
function parseGitHubRepositoryUrl(rawUrl) {
  const trimmed = rawUrl.trim().replace(SHORT_REPO_RE, "git@github.com:$1/$2");
  for (const pattern of REPO_URL_RES) {
    const [, host, owner, repo] = pattern.exec(trimmed) ?? [];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  return;
}
var runGhApi = Effect.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn("gh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal
      });
      const outChunks = [];
      const errChunks = [];
      proc.stdout.on("data", (chunk) => outChunks.push(chunk));
      proc.stderr.on("data", (chunk) => errChunks.push(chunk));
      proc.once("error", reject);
      proc.once("close", (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8")
        });
      });
      return promise;
    },
    catch: (error) => new DoctorGitHubError({
      repo: endpoint,
      message: error instanceof Error ? error.message : String(error)
    })
  });
});
var HTTP_STATUS_RE = /\(HTTP (\d{3})\)/u;
var request = Effect.fn("request")(function* (host, endpoint, schema) {
  const { exitCode, stdout, stderr } = yield* runGhApi(host, endpoint);
  if (exitCode !== 0) {
    const status = HTTP_STATUS_RE.exec(stderr)?.[1];
    return yield* new DoctorGitHubError({
      repo: endpoint,
      message: stderr.trim() || `gh api exited ${String(exitCode)}`,
      status: status === undefined ? undefined : Number(status)
    });
  }
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(stdout).pipe(Effect.mapError((error) => new DoctorGitHubError({
    repo: endpoint,
    message: `unexpected answer from ${endpoint}: ${error.message}`
  })));
});
var Checks = Schema.Array(Schema.Struct({ context: Schema.String }));
var StatusChecks = Schema.Struct({
  contexts: Schema.optional(Schema.Array(Schema.String)),
  checks: Schema.optional(Checks)
});
var Repository = Schema.Struct({ default_branch: Schema.String });
var Protection = Schema.Struct({
  required_pull_request_reviews: Schema.optional(Schema.Unknown),
  required_status_checks: Schema.optional(StatusChecks)
});
var Branch = Schema.Struct({
  protection: Schema.Struct({
    enabled: Schema.Boolean,
    required_status_checks: Schema.optional(StatusChecks)
  })
});
var Rules = Schema.Array(Schema.Struct({
  type: Schema.String,
  parameters: Schema.optional(Schema.Struct({ required_status_checks: Schema.optional(Checks) }))
}));
var listChecks = (required) => [
  ...required?.contexts ?? [],
  ...(required?.checks ?? []).map(({ context }) => context)
];
var isPlanLimit = (error) => error.status === 403 && /upgrade to github/iu.test(error.message);
var NO_CLASSIC = {
  isProtected: false,
  requiresPullRequest: false,
  checks: []
};
var readClassicProtection = Effect.fn("readClassicProtection")(function* (host, branchPath) {
  const read = yield* Effect.result(request(host, `${branchPath}/protection`, Protection));
  if (Result.isSuccess(read)) {
    const protection = read.success;
    return {
      isProtected: true,
      requiresPullRequest: protection.required_pull_request_reviews !== undefined,
      checks: listChecks(protection.required_status_checks)
    };
  }
  const error = read.failure;
  if (error.status === 404 && error.message.includes("Branch not protected")) {
    return NO_CLASSIC;
  }
  if (isPlanLimit(error))
    return NO_CLASSIC;
  if (error.status !== 403 && error.status !== 404)
    return yield* error;
  const { protection } = yield* request(host, branchPath, Branch);
  return protection.enabled ? {
    isProtected: true,
    requiresPullRequest: undefined,
    checks: listChecks(protection.required_status_checks)
  } : NO_CLASSIC;
});
var RULES_PER_PAGE = 100;
var readRules = Effect.fn("readRules")(function* (host, rulesPath) {
  const rules = [];
  for (let page = 1;; page += 1) {
    const read = yield* Effect.result(request(host, `${rulesPath}?per_page=${String(RULES_PER_PAGE)}&page=${String(page)}`, Rules));
    if (Result.isFailure(read)) {
      if (isPlanLimit(read.failure))
        return;
      return yield* read.failure;
    }
    rules.push(...read.success);
    if (read.success.length < RULES_PER_PAGE)
      return rules;
  }
});
var inspectGitHubViaGh = Effect.fn("inspectGitHubViaGh")(function* (target) {
  const repoPath = `repos/${target.owner}/${target.repo}`;
  const { default_branch: defaultBranch } = yield* request(target.host, repoPath, Repository);
  const branch = encodeURIComponent(defaultBranch);
  const [classic, found] = yield* Effect.all([
    readClassicProtection(target.host, `${repoPath}/branches/${branch}`),
    readRules(target.host, `${repoPath}/rules/branches/${branch}`)
  ], { concurrency: 2 });
  const rules = found ?? [];
  const requiresPullRequest = rules.some(({ type }) => type === "pull_request") || classic.requiresPullRequest;
  if (requiresPullRequest === undefined) {
    return yield* new DoctorGitHubError({
      repo: repoPath,
      message: `only an administrator can see whether the classic protection of \`${defaultBranch}\` requires pull requests`
    });
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset: classic.isProtected || rules.length > 0,
    requiresPullRequest,
    requiredStatusChecks: [
      ...new Set([
        ...classic.checks,
        ...rules.flatMap(({ type, parameters }) => type === "required_status_checks" ? (parameters?.required_status_checks ?? []).map(({ context }) => context) : [])
      ])
    ],
    note: found === undefined ? "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository)." : undefined
  };
});
var TS_JOB_NAME_RE = /\b(typescript|effect|verify|check|lint)\b/iu;
function fitsName(check, name) {
  const text = check.toLowerCase();
  const [first = "", ...parts] = name.toLowerCase().split("?");
  const last = parts.pop();
  if (last === undefined)
    return text === first;
  if (!text.startsWith(first))
    return false;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found === -1)
      return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}
function findMissingTypeScriptStatusChecks(state, checkNames) {
  if (state.requiredStatusChecks.length === 0)
    return [];
  return checkNames.filter((name) => TS_JOB_NAME_RE.test(name) && !state.requiredStatusChecks.some((check) => fitsName(check, name)));
}
export {
  DoctorGitHub,
  DoctorGitHubError,
  findMissingTypeScriptStatusChecks,
  parseGitHubRepositoryUrl
};
