export type TomlValue = string | number | boolean;

export type TomlDocument = Readonly<
  Record<string, Readonly<Record<string, TomlValue>>>
>;

function stripInlineComment(raw: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return raw.slice(0, i).trim();
    }
  }

  return raw.trim();
}

function parseTomlValue(raw: string): TomlValue | undefined {
  const value = stripInlineComment(raw);
  if (value === "true") return true;
  if (value === "false") return false;
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  const normalizedNumber = value.replaceAll("_", "");
  if (/^-?\d+(?:\.\d+)?$/u.test(normalizedNumber)) {
    const parsed = Number(normalizedNumber);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** Parse flat and `[section]` key/value entries from `bunfig.toml`. */
export function parseSimpleToml(input: string): TomlDocument {
  const sections: Record<string, Record<string, TomlValue>> = {
    "": {},
  };
  let currentSection = "";

  for (const rawLine of input.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const sectionMatch = /^\[([A-Za-z0-9_.-]+)\](?:\s*#.*)?$/u.exec(trimmed);
    if (sectionMatch !== null) {
      const sectionName = sectionMatch[1];
      if (sectionName !== undefined) {
        currentSection = sectionName;
        sections[currentSection] ??= {};
      }
      continue;
    }

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = trimmed
      .slice(0, eqIndex)
      .trim()
      .replace(/^["']|["']$/gu, "");
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    const parsed = parseTomlValue(rawValue);
    if (key.length > 0 && parsed !== undefined) {
      const target = (sections[currentSection] ??= {});
      target[key] = parsed;
    }
  }

  return sections;
}
