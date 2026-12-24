import { Result } from "effect";
import { Jsonc } from "effect/encoding";

/** Parse JSON with comments and trailing commas, as `tsconfig.json` and `.oxlintrc.json` allow. */
export function parseJsonc(input: string): Result.Result<unknown, string> {
  return Result.mapError(
    Jsonc.parse(input, { allowTrailingComma: true }),
    (error) => error.message,
  );
}
