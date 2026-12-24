/** When a use of something needs an Effect. Without any of these, always. */
interface Use {
  /** The name alone does nothing, as in `Schema.instanceOf(Date)`. */
  readonly onlyCalled?: true;
  /** A call with a text that stands in the code always gives the same. */
  readonly unlessFixedText?: true;
  /** At the top level of a file it starts or ends the program. */
  readonly onlyInFunctions?: true;
}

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

const URL_CLASS = parts(
  { onlyCalled: true, unlessFixedText: true },
  work("createObjectURL", "revokeObjectURL"),
  CALCULATES,
);
const READS_TEXT = all({ use: { unlessFixedText: true } });

const BUN = worksExcept(
  "CryptoHasher",
  "color",
  "concatArrayBuffers",
  "deepEquals",
  "deepMatch",
  "escapeHTML",
  "fileURLToPath",
  "hash",
  "indexOfLine",
  "inspect",
  "pathToFileURL",
  "revision",
  "semver",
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

const MODULES: Readonly<Record<string, Part>> = {
  async_hooks: CALCULATES,
  buffer: calculatesExcept(READS_TEXT("atob", "btoa")),
  bun: BUN,
  "bun:ffi": worksExcept("FFIType", "suffix"),
  "bun:sqlite": worksExcept("SQLiteError", "constants"),
  crypto: worksExcept(
    "constants",
    "createHash",
    "createHmac",
    "timingSafeEqual",
  ),
  events: calculatesExcept(work("on", "once")),
  fs: worksExcept("constants"),
  "fs/promises": worksExcept("constants"),
  http: worksExcept("METHODS", "STATUS_CODES"),
  os: worksExcept("EOL", "constants", "devNull"),
  path: CALCULATES,
  "path/posix": CALCULATES,
  "path/win32": CALCULATES,
  process: PROCESS,
  punycode: CALCULATES,
  querystring: CALCULATES,
  string_decoder: CALCULATES,
  url: calculatesExcept({ URL: URL_CLASS }),
  util: calculatesExcept(work("parseArgs")),
  "util/types": CALCULATES,
};

// Built-in modules that code also imports without `node:`.
const BARE =
  /^(?:assert(?:\/strict)?|child_process|cluster|dgram|dns(?:\/promises)?|https|http2|inspector|module|net|perf_hooks|readline(?:\/promises)?|repl|stream(?:\/.+)?|timers(?:\/promises)?|tls|tty|v8|vm|worker_threads|zlib)$/u;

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
    "BigInt",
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
    "Headers",
    "Infinity",
    "Int16Array",
    "Int32Array",
    "Int8Array",
    "Intl",
    "Iterator",
    "Map",
    "NaN",
    "Number",
    "Object",
    "Proxy",
    "RangeError",
    "ReferenceError",
    "Reflect",
    "RegExp",
    "Response",
    "Set",
    "SharedArrayBuffer",
    "String",
    "SuppressedError",
    "Symbol",
    "SyntaxError",
    "TextDecoder",
    "TextEncoder",
    "TypeError",
    "URIError",
    "URLSearchParams",
    "Uint16Array",
    "Uint32Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "WeakMap",
    "WeakRef",
    "WeakSet",
    "__dirname",
    "__filename",
    "arguments",
    "encodeURI",
    "encodeURIComponent",
    "escape",
    "exports",
    "isFinite",
    "isNaN",
    "module",
    "parseFloat",
    "parseInt",
    "structuredClone",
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
  ...READS_TEXT("atob", "btoa", "decodeURI", "decodeURIComponent"),
  AbortSignal: calculatesExcept(work("timeout")),
  Array: calculatesExcept(work("fromAsync")),
  Bun: BUN,
  Date: parts({ onlyCalled: true }, work("now"), CALCULATES),
  Function: { use: { onlyCalled: true } },
  Math: calculatesExcept(work("random")),
  Promise: parts({ onlyCalled: true }, calculate("prototype"), WORKS),
  Request: { use: { onlyCalled: true, unlessFixedText: true } },
  URL: URL_CLASS,
  process: PROCESS,
  // The rule reports a call of it with the module that it loads.
  require: calculatesExcept(work("resolve")),
};

/** `Node.TEXT_NODE` and `WebSocket.OPEN` */
const CONSTANT = /^[A-Z][A-Z\d_]*$/u;
const UNKNOWN: Part = {
  use: {},
  member: (name) => (CONSTANT.test(name) ? CALCULATES : WORKS),
};

const THIS = new Set(["global", "globalThis", "self", "window"]);
const GLOBAL_THIS: Part = { use: {}, member: globalPart };

/** A name that no import and no variable declares. */
export function globalPart(name: string): Part {
  if (THIS.has(name)) return GLOBAL_THIS;
  return Object.hasOwn(GLOBALS, name) ? GLOBALS[name]! : UNKNOWN;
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
