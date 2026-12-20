import { Result, Schema } from "effect";
import { parse, TomlError } from "smol-toml";
import type { Finding } from "./fs.ts";

const runsWithBun = Schema.is(Schema.Struct({ bun: Schema.Literal(true) }));
const hasMinimumReleaseAge = Schema.is(
  Schema.Struct({
    minimumReleaseAge: Schema.Finite.check(
      Schema.isGreaterThanOrEqualTo(86400),
    ),
  }),
);
const hasPrintWidth = Schema.is(
  Schema.Struct({ printWidth: Schema.Literal(80) }),
);

const hasInstallLinker = Schema.is(Schema.Struct({ linker: Schema.String }));

export function extractBunfigLinker(input: string): string | undefined {
  const parsed = Result.try(() => parse(input));
  if (Result.isFailure(parsed)) return undefined;
  const install = parsed.success["install"];
  return hasInstallLinker(install) ? install.linker : undefined;
}

export function inspectBunfig(input: string): ReadonlyArray<Finding> {
  const findings: Array<Finding> = [];
  const report = (code: string, message: string) => {
    findings.push({ code, severity: "error", message, file: "bunfig.toml" });
  };

  const parsed = Result.try(() => parse(input));
  if (Result.isFailure(parsed)) {
    const error = parsed.failure;
    const location =
      error instanceof TomlError
        ? ` at line ${error.line}, column ${error.column}`
        : "";
    report("bunfig-invalid", `Invalid TOML${location}.`);
    return findings;
  }

  const { run, install, fmt } = parsed.success;
  if (!runsWithBun(run)) {
    report(
      "bunfig-run-bun",
      "bunfig.toml must set `bun = true` under `[run]`.",
    );
  }
  if (!hasMinimumReleaseAge(install)) {
    report(
      "bunfig-minimum-release-age",
      "bunfig.toml must set `minimumReleaseAge = 86400` (or higher) under `[install]`.",
    );
  }
  if (!hasPrintWidth(fmt)) {
    report(
      "bunfig-fmt-print-width",
      "bunfig.toml must set `printWidth = 80` under `[fmt]` for consistent `bun fmt` output.",
    );
  }
  return findings;
}
