import { Result, Schema } from "effect";
import * as Toml from "effect/encoding/Toml";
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

const hasTimeout = Schema.is(Schema.Struct({ timeout: Schema.Unknown }));

const hasInstallLinker = Schema.is(Schema.Struct({ linker: Schema.String }));

const TOML_LOCATION_RE = /\bat line (\d+), column (\d+)\b/u;

export function extractBunfigLinker(input: string): string | undefined {
  const parsed = Toml.parse(input);
  if (Result.isFailure(parsed)) return undefined;
  const install = parsed.success["install"];
  return hasInstallLinker(install) ? install.linker : undefined;
}

export function inspectBunfig(input: string): ReadonlyArray<Finding> {
  const findings: Array<Finding> = [];
  const report = (code: string, message: string) => {
    findings.push({ code, severity: "error", message, file: "bunfig.toml" });
  };

  const parsed = Toml.parse(input);
  if (Result.isFailure(parsed)) {
    const match = TOML_LOCATION_RE.exec(parsed.failure.message);
    const location =
      match?.[1] !== undefined && match[2] !== undefined
        ? ` at line ${match[1]}, column ${match[2]}`
        : "";
    report("bunfig-invalid", `Invalid TOML${location}.`);
    return findings;
  }

  const { run, install, fmt, test } = parsed.success;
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
  if (hasTimeout(test)) {
    findings.push({
      code: "bunfig-test-timeout",
      severity: "warn",
      message:
        "Bun 1.5.0 ignores `timeout` under `[test]`, so tests still stop after 5 seconds. Remove it and pass the limit in the `test` script, as in `bun test --timeout 30000`.",
      file: "bunfig.toml",
    });
  }
  return findings;
}
