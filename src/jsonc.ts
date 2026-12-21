import { Result, Schema } from "effect";

const decodeJsonUnknown = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);

function stripJsonCommentsAndTrailingCommasResult(
  input: string,
): Result.Result<string, string> {
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  let out = "";
  let inString = false;
  let escaping = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch ?? "";
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return Result.fail("Unterminated block comment");
      }
      continue;
    }

    out += ch ?? "";
    i += 1;
  }

  let cleaned = "";
  inString = false;
  escaping = false;

  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch ?? "";
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ",") {
      let k = j + 1;
      while (k < out.length) {
        const look = out[k];
        if (look === " " || look === "\t" || look === "\n" || look === "\r") {
          k += 1;
          continue;
        }
        break;
      }
      const nextToken = out[k];
      if (nextToken === "}" || nextToken === "]") {
        continue;
      }
    }

    cleaned += ch ?? "";
  }

  return Result.succeed(cleaned);
}

/** Strip leading UTF-8 BOM, JSONC comments (`//`, `/* ... *\/`), and trailing commas outside string literals. */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  const result = stripJsonCommentsAndTrailingCommasResult(input);
  return Result.isSuccess(result) ? result.success : input;
}

export function parseJsonc(input: string): Result.Result<unknown, string> {
  return Result.flatMap(
    stripJsonCommentsAndTrailingCommasResult(input),
    (sanitized) =>
      Result.mapError(decodeJsonUnknown(sanitized), (error) => error.message),
  );
}
