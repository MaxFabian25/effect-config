import type { ESTree } from "@oxlint/plugins";

/** An argument whose value stands in the code, or undefined for any other. */
export type FixedArgument = ESTree.Node | undefined;

/** When a use of something needs an Effect. Without any of these, always. */
interface Use {
  /** The name alone does nothing, as in `Schema.instanceOf(Date)`. */
  readonly onlyCalled?: true;
  /** A call with these arguments gives the same each time. */
  readonly harmless?: (args: ReadonlyArray<FixedArgument>) => boolean;
  /** At the top level of a file it starts or ends the program. */
  readonly onlyInFunctions?: true;
}

const allFixed = (args: ReadonlyArray<FixedArgument>): boolean =>
  args.every((arg) => arg !== undefined);
const firstFixed = ([first]: ReadonlyArray<FixedArgument>): boolean =>
  first !== undefined;
const isKey = (key: ESTree.Node, name: string): boolean =>
  key.type === "Literal"
    ? key.value === name
    : key.type === "Identifier" && key.name === name;
/** The options turn `name` on. */
const hasOption = (args: ReadonlyArray<FixedArgument>, name: string): boolean =>
  args.some(
    (arg) =>
      arg?.type === "ObjectExpression" &&
      arg.properties.some(
        (property) =>
          property.type === "Property" &&
          isKey(property.key, name) &&
          !(
            property.value.type === "Literal" && property.value.value === false
          ),
      ),
  );

/** Something that the runtime gives to every program, such as `fs` or `Date`. */
export interface Part {
  /** Missing for what only calculates. */
  readonly use?: Use;
  readonly member?: (name: string) => Part;
}

const CALCULATES: Part = {};
const WORKS: Part = { use: {} };

const all =
  (part: Part) =>
  (...names: ReadonlyArray<string>): Readonly<Record<string, Part>> =>
    Object.fromEntries(names.map((name) => [name, part]));
const calculate = all(CALCULATES);
const work = all(WORKS);

/** A part whose members differ. `rest` is what the members without a name here do. */
const parts = (
  use: Use | undefined,
  members: Readonly<Record<string, Part>>,
  rest: Part,
): Part => ({
  ...(use === undefined ? {} : { use }),
  member: (name) => (Object.hasOwn(members, name) ? members[name]! : rest),
});

/** A module or an object of which only the named members calculate. */
function worksExcept(
  ...names: ReadonlyArray<string | Readonly<Record<string, Part>>>
): Part {
  const members = Object.assign(
    {},
    ...names.map((name) => (typeof name === "string" ? calculate(name) : name)),
  );
  return parts({}, members, WORKS);
}

const calculatesExcept = (members: Readonly<Record<string, Part>>): Part =>
  parts(undefined, members, CALCULATES);

/** A function that throws on wrong text, and a class that does. */
const readText = all({ use: { harmless: allFixed } });
const READS_TEXT: Use = { onlyCalled: true, harmless: allFixed };
const makeHash = all({ use: { onlyCalled: true, harmless: firstFixed } });

const URL_CLASS = parts(
  READS_TEXT,
  work("createObjectURL", "revokeObjectURL"),
  CALCULATES,
);

/** Without a language or a time zone these use the ones of the computer. */
const INTL = parts(
  undefined,
  {
    DateTimeFormat: {
      use: {
        onlyCalled: true,
        harmless: (args) => allFixed(args) && hasOption(args, "timeZone"),
      },
    },
  },
  {
    use: {
      onlyCalled: true,
      harmless: (args) => args.length > 0 && allFixed(args),
    },
  },
);

const BUN = worksExcept(
  makeHash("CryptoHasher"),
  "color",
  "concatArrayBuffers",
  "deepEquals",
  "deepMatch",
  "escapeHTML",
  readText("fileURLToPath"),
  "hash",
  "indexOfLine",
  "inspect",
  "pathToFileURL",
  "revision",
  { semver: calculatesExcept(readText("order")) },
  "stringWidth",
  "stripANSI",
  "version",
  "wrapAnsi",
);

const PROCESS = worksExcept(
  "arch",
  "config",
  "execPath",
  "features",
  "pid",
  "platform",
  "ppid",
  "release",
  "title",
  "version",
  "versions",
  { exitCode: { use: { onlyInFunctions: true } } },
);

const TEXT_DECODER: Part = {
  use: {
    onlyCalled: true,
    // With `fatal` it throws on bytes that aren't valid.
    harmless: (args) => allFixed(args) && !hasOption(args, "fatal"),
  },
};

const MODULES: Readonly<Record<string, Part>> = {
  async_hooks: CALCULATES,
  buffer: calculatesExcept({
    ...readText("atob", "btoa"),
    ...work("transcode"),
  }),
  bun: BUN,
  "bun:ffi": worksExcept("FFIType", "suffix"),
  "bun:sqlite": worksExcept("SQLiteError", "constants"),
  crypto: worksExcept("constants", makeHash("createHash", "createHmac")),
  events: calculatesExcept({
    ...work("on", "once"),
    EventEmitter: calculatesExcept(work("on", "once")),
  }),
  fs: worksExcept("constants"),
  "fs/promises": worksExcept("constants"),
  http: worksExcept("METHODS", "STATUS_CODES"),
  os: worksExcept("EOL", "constants", "devNull"),
  path: CALCULATES,
  "path/posix": CALCULATES,
  "path/win32": CALCULATES,
  process: PROCESS,
  querystring: calculatesExcept(readText("encode", "escape", "stringify")),
  string_decoder: CALCULATES,
  url: calculatesExcept({
    ...readText(
      "fileURLToPath",
      "fileURLToPathBuffer",
      "format",
      "parse",
      "resolve",
    ),
    URL: URL_CLASS,
  }),
  util: calculatesExcept({
    // `styleText` reads the settings of the terminal.
    ...work("debug", "debuglog", "parseArgs", "styleText"),
    MIMEType: { use: READS_TEXT },
    TextDecoder: TEXT_DECODER,
  }),
  "util/types": CALCULATES,
};

// Built-in modules that code also imports without `node:`.
const BARE =
  /^(?:assert(?:\/strict)?|child_process|cluster|console|constants|dgram|diagnostics_channel|dns(?:\/promises)?|domain|https|http2|inspector(?:\/promises)?|module|net|perf_hooks|readline(?:\/promises)?|repl|stream(?:\/.+)?|sys|timers(?:\/promises)?|tls|trace_events|tty|v8|vm|wasi|worker_threads|zlib)$/u;

/** A module of the runtime, or undefined for another module. */
export function runtimeModule(source: string | undefined): Part | undefined {
  if (source === undefined) return undefined;
  const name = source.replace(/^node:/u, "");
  if (Object.hasOwn(MODULES, name)) return MODULES[name];
  return name !== source || source.startsWith("bun:") || BARE.test(source)
    ? worksExcept()
    : undefined;
}

/** What works without an import. A name that isn't here needs an Effect. */
const GLOBALS: Readonly<Record<string, Part>> = {
  ...calculate(
    "AbortController",
    "AggregateError",
    "ArrayBuffer",
    "AsyncDisposableStack",
    "BigInt64Array",
    "BigUint64Array",
    "Blob",
    "Boolean",
    "Buffer",
    "CSS",
    "CustomEvent",
    "DOMException",
    "DataView",
    "DisposableStack",
    "Error",
    "EvalError",
    "Event",
    "EventTarget",
    "File",
    "FinalizationRegistry",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "FormData",
    "Infinity",
    "Int16Array",
    "Int32Array",
    "Int8Array",
    "Iterator",
    "Map",
    "NaN",
    "Number",
    "Object",
    "Proxy",
    "RangeError",
    "ReferenceError",
    "Reflect",
    "Set",
    "SharedArrayBuffer",
    "String",
    "SuppressedError",
    "Symbol",
    "SyntaxError",
    "TextEncoder",
    "TypeError",
    "URIError",
    "URLSearchParams",
    "Uint16Array",
    "Uint32Array",
    "Uint8ClampedArray",
    "WeakMap",
    "WeakRef",
    "WeakSet",
    "__dirname",
    "__filename",
    "arguments",
    "escape",
    "exports",
    "isFinite",
    "isNaN",
    "module",
    "parseFloat",
    "parseInt",
    "undefined",
    "unescape",
    // T3 Code gives these to its workflows.
    "Duration",
    "Effect",
    "Option",
    "Schedule",
    "Schema",
    "T3",
    // These only stop what counts already.
    "cancelAnimationFrame",
    "clearImmediate",
    "clearInterval",
    "clearTimeout",
  ),
  ...readText(
    "atob",
    "btoa",
    "decodeURI",
    "decodeURIComponent",
    "encodeURI",
    "encodeURIComponent",
  ),
  AbortSignal: calculatesExcept(work("timeout")),
  Array: calculatesExcept(work("fromAsync")),
  BigInt: parts({ harmless: allFixed }, {}, CALCULATES),
  Bun: BUN,
  Date: parts({ onlyCalled: true }, work("now"), CALCULATES),
  Function: { use: { onlyCalled: true } },
  Headers: { use: READS_TEXT },
  Intl: INTL,
  Math: calculatesExcept(work("random")),
  Promise: parts({ onlyCalled: true }, calculate("prototype"), WORKS),
  RegExp: parts(READS_TEXT, {}, CALCULATES),
  Request: { use: READS_TEXT },
  // A wrong status or header throws.
  Response: parts(
    {
      onlyCalled: true,
      harmless: (args) => args.length < 2 || args[1] !== undefined,
    },
    readText("json", "redirect"),
    CALCULATES,
  ),
  TextDecoder: TEXT_DECODER,
  URL: URL_CLASS,
  Uint8Array: calculatesExcept(readText("fromBase64", "fromHex")),
  process: PROCESS,
  // The rule reports a call of it with the module that it loads.
  require: calculatesExcept(work("resolve")),
};

/** `Node.TEXT_NODE` and `WebSocket.OPEN`, but not `document.URL` */
const CLASS = /^[A-Z]/u;
const CONSTANT = /^[A-Z][A-Z\d_]*$/u;
const unknownPart = (global: string): Part => ({
  use: {},
  member: (name) =>
    CLASS.test(global) && CONSTANT.test(name) ? CALCULATES : WORKS,
});
/** `__VERSION__`, which a build replaces by its value. */
const BUILD_CONSTANT = /^(?=.*_)[A-Z\d_]+$/u;

const THIS = new Set(["global", "globalThis", "self", "window"]);
const GLOBAL_THIS: Part = { use: {}, member: globalPart };

/** A name that no import and no variable declares. */
export function globalPart(name: string): Part {
  if (THIS.has(name)) return GLOBAL_THIS;
  if (Object.hasOwn(GLOBALS, name)) return GLOBALS[name]!;
  return BUILD_CONSTANT.test(name) ? CALCULATES : unknownPart(name);
}

/** `import.meta`. Its other members read a setting or another file. */
export const IMPORT_META = worksExcept(
  "dir",
  "dirname",
  "file",
  "filename",
  "main",
  "path",
  "url",
);

/** Functions of Effect that run an Effect as plain code. */
const RUNS = /^run(?:Callback|Fork|Promise|Sync)(?:Exit)?(?:With)?$/u;
/** Functions of Effect that throw, or that work outside an Effect. */
const THROWS =
  /^(?!(?:allow|has|is)Unsafe$).*(?:Unsafe|OrThrow(?:With)?)$|^(?:decode|encode)(?:Unknown)?(?:Promise|Sync)$|^asserts$/u;

export const runsEffect = (name: string): boolean => RUNS.test(name);
export const leavesEffect = (name: string): boolean =>
  RUNS.test(name) || THROWS.test(name);
