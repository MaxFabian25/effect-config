import { describe, expect, it, test } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import fsDefault from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";
import packageJson from "../package.json" with { type: "json" };
import {
  isTypesVersion,
  TYPESCRIPT_VERSION,
} from "../src/import-conditions.ts";
import {
  canonicalizeCycle,
  checkModuleBoundaries,
  extractModuleImports,
  runModuleBoundariesCli,
} from "../src/module-boundaries.ts";
import type { ModuleBoundaryReport } from "../src/module-boundaries.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

async function makeFixture(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ec-mod-boundaries-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  return dir;
}

const withFixture = <A, E>(
  files: Readonly<Record<string, string>>,
  use: (dir: string) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => makeFixture(files)),
    use,
    (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
  );

const BASELINE = "baseline.json";

/** Runs the CLI, and returns its exit code with everything that it printed. */
const runCli = Effect.fnUntraced(function* (...argv: ReadonlyArray<string>) {
  const printed: Array<string> = [];
  const print = (text: string) => {
    printed.push(text);
  };
  const recorder: Console.Console = { ...console, log: print, error: print };
  const status = yield* runModuleBoundariesCli(argv).pipe(
    Effect.provideService(Console.Console, recorder),
  );
  return { status, output: printed.join("\n") };
});

/** Files `src/f1.ts` to `src/f<size>.ts` that all import each other, except for the imports in `without`. */
const mesh = (
  size: number,
  without: ReadonlyArray<string> = [],
): Record<string, string> => {
  const names = Array.from({ length: size }, (_, i) => `f${String(i + 1)}`);
  return Object.fromEntries(
    names.map((from) => [
      `src/${from}.ts`,
      names
        .filter((to) => to !== from && !without.includes(`${from} -> ${to}`))
        .map((to) => `import "./${to}.ts";\n`)
        .join(""),
    ]),
  );
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>) =>
  Effect.promise(async () => {
    for (const [rel, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, rel), content, "utf8");
    }
  });

const readBaseline = (dir: string) =>
  Effect.promise(() => fs.readFile(path.join(dir, BASELINE), "utf8"));

const decodeBaseline = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
  { onExcessProperty: "error" },
);

/** Leaves out the imports, which is the file that a version before `imports` wrote. */
const makeBaselineOld = Effect.fnUntraced(function* (dir: string) {
  const { imports, ...old } = decodeBaseline(yield* readBaseline(dir));
  expect(imports).toBeInstanceOf(Array);
  expect(old.cycles).toHaveLength(250);
  yield* writeFiles(dir, { [BASELINE]: JSON.stringify(old) });
});

/** Writes a baseline for `before`, changes the files to `after` and checks them. */
const ratchetMesh = <E>(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
  use: (
    check: {
      readonly status: number;
      readonly output: string;
    },
    dir: string,
    baseline: string,
  ) => Effect.Effect<void, E>,
  prepare: (dir: string) => Effect.Effect<void> = () => Effect.void,
) =>
  withFixture(
    { "package.json": JSON.stringify({ name: "mesh" }), ...before },
    (dir) =>
      Effect.gen(function* () {
        const baseline = path.join(dir, BASELINE);
        yield* runCli("--write-baseline", baseline, dir);
        yield* prepare(dir);
        yield* writeFiles(dir, after);
        yield* use(yield* runCli("--baseline", baseline, dir), dir, baseline);
      }),
  );

describe("a baseline for a group with more cycles than the list holds", () => {
  it.effect("passes without a change, and says that the list was cut", () =>
    ratchetMesh(mesh(7), {}, ({ status, output }) =>
      Effect.sync(() => {
        expect(status, output).toBe(0);
        expect(output).toContain("PASS");
        expect(output).toContain(
          "INFO the list of cycles stops at 250 for a group of 7 files, the first of which is src/f1.ts. A baseline compares the group's 42 imports instead.",
        );
        expect(output).not.toContain("tightened");
        expect(output).not.toContain("may be new");
      }),
    ),
  );

  it.effect("fails on a new import, and names only that import", () =>
    ratchetMesh(
      // The search finds 250 cycles that start with `f1 -> f2`, so none through this import.
      mesh(7, ["f1 -> f7"]),
      mesh(7),
      Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
        expect(status, output).toBe(1);
        expect(output.match(/^FAIL.*$/gmu)).toEqual([
          "FAIL [no-circular-dependency] src/f1.ts -> src/f7.ts (this import is on a cycle that the baseline doesn't have)",
        ]);
        const before = yield* readBaseline(dir);
        const update = yield* runCli("--update-baseline", baseline, dir);
        expect(update.status).toBe(1);
        expect(yield* readBaseline(dir)).toBe(before);
      }),
    ),
  );

  it.effect("calls no cycle resolved when a new import fills the list", () =>
    ratchetMesh(
      // With this import, the search finds 250 other cycles first. The old ones all remain.
      mesh(7, ["f1 -> f2"]),
      mesh(7),
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status).toBe(1);
          expect(output).not.toContain("tightened");
        }),
    ),
  );

  it.effect("passes when an import goes, and then keeps it out", () =>
    ratchetMesh(
      mesh(7),
      mesh(7, ["f1 -> f2"]),
      Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
        expect(status, output).toBe(0);
        expect(output).toContain("1 resolved import(s)) via --update-baseline");
        const update = yield* runCli("--update-baseline", baseline, dir);
        expect(update.status, update.output).toBe(0);
        expect(update.output).toContain("the list of cycles stops at 250");
        const again = yield* runCli("--baseline", baseline, dir);
        expect(again.output).not.toContain("tightened");
        yield* writeFiles(dir, mesh(7));
        const back = yield* runCli("--baseline", baseline, dir);
        expect(back.status).toBe(1);
        expect(back.output).toContain("src/f1.ts -> src/f2.ts");
      }),
    ),
  );

  it.effect("reports an import that goes from outside the listed cycles", () =>
    ratchetMesh(
      mesh(7),
      // The 250 listed cycles all start with `f1 -> f2`.
      mesh(7, ["f1 -> f7"]),
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status, output).toBe(0);
          expect(output).toContain(
            "0 resolved cycle(s), 1 resolved import(s)) via --update-baseline",
          );
        }),
    ),
  );

  it.effect("reports a resolved cycle of a group with a full list", () =>
    ratchetMesh(
      { "src/x.ts": 'import "./y.ts";\n', "src/y.ts": 'import "./x.ts";\n' },
      { "src/x.ts": "" },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status, output).toBe(0);
          expect(output).toContain(
            "(0 resolved violation(s), 1 resolved cycle(s)) via --update-baseline",
          );
        }),
    ),
  );

  it.effect("fails when another file joins the group", () =>
    ratchetMesh(
      mesh(7),
      {
        "src/f7.ts": `${mesh(7)["src/f7.ts"] ?? ""}import "./g.ts";\n`,
        "src/g.ts": 'import "./f1.ts";\n',
      },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status).toBe(1);
          expect(output.match(/^FAIL.*$/gmu)).toEqual([
            expect.stringContaining("src/f7.ts -> src/g.ts"),
            expect.stringContaining("src/g.ts -> src/f1.ts"),
          ]);
        }),
    ),
  );

  it.effect("passes when the group gets small enough for a full list", () =>
    ratchetMesh(
      mesh(7),
      { ...mesh(4), "src/f5.ts": "", "src/f6.ts": "", "src/f7.ts": "" },
      Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
        expect(status, output).toBe(0);
        expect(output).not.toContain("stops at 250");
        const update = yield* runCli("--update-baseline", baseline, dir);
        expect(update.status, update.output).toBe(0);
        const { imports, cycles } = decodeBaseline(yield* readBaseline(dir));
        expect(imports).toBeUndefined();
        // Four files that all import each other have 6 cycles of two, 8 of three and 6 of four.
        expect(cycles).toHaveLength(20);
      }),
    ),
  );

  it.effect("names the imports that make a listed group too large", () =>
    ratchetMesh(
      { ...mesh(4), "src/f5.ts": "", "src/f6.ts": "", "src/f7.ts": "" },
      mesh(7),
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status).toBe(1);
          // All 42 imports of the seven files, less the 12 between the first four.
          expect(output.match(/^FAIL.*$/gmu)).toHaveLength(30);
          expect(output).not.toContain("src/f1.ts -> src/f2.ts (this import");
        }),
    ),
  );

  it.effect("fails on a new cycle in another group", () =>
    ratchetMesh(
      mesh(7),
      { "src/x.ts": 'import "./y.ts";\n', "src/y.ts": 'import "./x.ts";\n' },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status).toBe(1);
          expect(output.match(/^FAIL.*$/gmu)).toEqual([
            "FAIL [no-circular-dependency] src/x.ts -> src/y.ts -> src/x.ts",
          ]);
        }),
    ),
  );

  it.effect("says without a baseline that the list was cut", () =>
    withFixture(
      { "package.json": JSON.stringify({ name: "mesh" }), ...mesh(7) },
      Effect.fnUntraced(function* (dir) {
        const { status, output } = yield* runCli(dir);
        expect(status).toBe(1);
        expect(output.match(/^FAIL.*$/gmu)).toHaveLength(250);
        expect(output).toContain("INFO the list of cycles stops at 250");
        const write = yield* runCli(
          "--write-baseline",
          path.join(dir, BASELINE),
          dir,
        );
        expect(write.output).toContain("INFO the list of cycles stops at 250");
      }),
    ),
  );
});

describe("a baseline that an earlier version cut without its imports", () => {
  it.effect("still passes without a change, and an update completes it", () =>
    ratchetMesh(
      mesh(7),
      {},
      Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
        expect(status, output).toBe(0);
        expect(output).toMatch(/INFO \d+ import\(s\) may be new/u);
        const update = yield* runCli("--update-baseline", baseline, dir);
        expect(update.status, update.output).toBe(0);
        expect(update.output).toContain("may be new");
        const again = yield* runCli("--baseline", baseline, dir);
        expect(again.status, again.output).toBe(0);
        expect(again.output).not.toContain("may be new");
      }),
      makeBaselineOld,
    ),
  );

  it.effect("passes when an import goes", () =>
    ratchetMesh(
      mesh(7),
      mesh(7, ["f1 -> f2"]),
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status, output).toBe(0);
        }),
      makeBaselineOld,
    ),
  );

  it.effect("passes when the group gets small enough for a full list", () =>
    ratchetMesh(
      mesh(7),
      // The old list holds only cycles through `f1`, so none of those that are left.
      { "src/f1.ts": "", "src/f2.ts": "", "src/f3.ts": "" },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status, output).toBe(0);
        }),
      makeBaselineOld,
    ),
  );

  it.effect("points to an import that may be new", () =>
    ratchetMesh(
      mesh(7, ["f1 -> f7"]),
      mesh(7),
      Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
        expect(status, output).toBe(0);
        expect(output).toContain("may be new");
        const report = yield* checkModuleBoundaries(dir, {
          baselinePath: baseline,
        });
        expect(report.ratchet?.uncheckedImports).toContain(
          "src/f1.ts -> src/f7.ts",
        );
      }),
      makeBaselineOld,
    ),
  );

  it.effect("fails when another file joins the group", () =>
    ratchetMesh(
      mesh(7),
      {
        "src/f7.ts": `${mesh(7)["src/f7.ts"] ?? ""}import "./g.ts";\n`,
        "src/g.ts": 'import "./f1.ts";\n',
      },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status).toBe(1);
          expect(output.match(/^FAIL.*$/gmu)).toHaveLength(2);
        }),
      makeBaselineOld,
    ),
  );
});

describe("effect-boundaries / module-boundaries", () => {
  test("canonicalizeCycle starts from lexicographically smallest node regardless of rotation", () => {
    const a = canonicalizeCycle(["c.ts", "a.ts", "b.ts", "c.ts"]);
    const b = canonicalizeCycle(["b.ts", "c.ts", "a.ts", "b.ts"]);
    expect(a).toEqual(b);
    expect(a.key).toBe("a.ts -> b.ts -> c.ts -> a.ts");
  });

  test("extractModuleImports distinguishes type-only imports from mixed runtime imports", () => {
    const imports = extractModuleImports(
      [
        'import type { Foo } from "./type-only";',
        'import { type Bar, type Baz } from "./all-inline-type";',
        'import { type Quux, runtimeVal } from "./mixed-runtime";',
        'export type { Out } from "./reexport-type";',
        'export { runtimeOut } from "./reexport-runtime";',
        'const dyn = import("./dynamic");',
        "void runtimeVal; void dyn;",
      ].join("\n"),
      "src/example.ts",
    );
    expect(imports).toEqual([
      { specifier: "./type-only", kind: "import-type" },
      { specifier: "./all-inline-type", kind: "import-type" },
      { specifier: "./mixed-runtime", kind: "import-statement" },
      { specifier: "./reexport-type", kind: "export-type" },
      { specifier: "./reexport-runtime", kind: "export-from" },
      { specifier: "./dynamic", kind: "dynamic-import" },
    ]);
  });

  test.each([
    ["a byte order mark", '\uFEFFimport { a } from "./a";', "import-statement"],
    [
      "a no-break space",
      'import\u00A0{ a }\u00A0from\u00A0"./a";',
      "import-statement",
    ],
    ["import defer", 'import defer * as a from "./a";', "import-statement"],
    ["import source", 'import source a from "./a";', "import-statement"],
    ["import.defer()", 'const a = import.defer("./a");', "dynamic-import"],
    ["import.source()", 'const a = import.source("./a");', "dynamic-import"],
    ["a default named defer", 'import defer from "./a";', "import-statement"],
    [
      "a default named source beside names",
      'import source, { a } from "./a";',
      "import-statement",
    ],
    [
      "a name called import",
      'import { import as a } from "./a";',
      "import-statement",
    ],
    [
      "a type called import",
      'import type { import as A } from "./a";',
      "import-type",
    ],
    ["a spread require", 'const a = { ...require("./a") };', "require-call"],
    [
      "a spread import",
      'const a = [...(await import("./a"))];',
      "dynamic-import",
    ],
    ["an unknown phase", 'import later * as a from "./a";', "unknown-form"],
    ["an unknown call", 'const a = import.later("./a");', "unknown-form"],
    [
      "an unknown form beside a type import",
      'import type { A } from "./a"; import later * as a from "./a";',
      "unknown-form",
    ],
    [
      "a known form beside an unknown one",
      'import later * as a from "./a"; import { b } from "./a";',
      "import-statement",
    ],
    ["an unknown export", 'export a, { b } from "./a";', "unknown-form"],
    ["a default named from", 'import from from "./a";', "import-statement"],
    ["a type named from", 'import type from from "./a";', "import-type"],
    ["a default named type", 'import type from "./a";', "import-statement"],
    ["a type called as", 'import { type as } from "./a";', "import-type"],
    [
      "a renamed type called as",
      'import { type as as A } from "./a";',
      "import-type",
    ],
    [
      "a value called type, renamed to as",
      'import { type as as } from "./a";',
      "import-statement",
    ],
    [
      "a type from an import call",
      'type A = import("./a", { with: { "resolution-mode": "import" } }).A;',
      "import-type",
    ],
    [
      "the type of a module",
      'const a = (b: typeof import("./a")) => b;',
      "import-type",
    ],
    ["a promise", 'import("./a").then(start);', "dynamic-import"],
    ["a trailing comma", 'const a = require("./a",);', "require-call"],
    ["an optional call", 'const a = require?.("./a");', "require-call"],
    ["extra brackets", 'const a = import(("./a"));', "dynamic-import"],
    [
      "import attributes",
      'const a = import("./a", { with: { type: "json" } });',
      "dynamic-import",
    ],
    ["a cast path", 'const a = import("./a" as string);', "dynamic-import"],
    [
      "a path that satisfies a type",
      'const a = import("./a" satisfies string);',
      "dynamic-import",
    ],
    [
      "a cast path in extra brackets",
      'const a = import(("./a" as (string)));',
      "dynamic-import",
    ],
  ])("extractModuleImports reads %s", (_, source, kind) => {
    expect(extractModuleImports(source, "src/example.ts")).toEqual([
      { specifier: "./a", kind },
    ]);
  });

  test.each([
    ["import.meta", 'import.meta.resolve("./a"); const { url } = import.meta;'],
    ["a method called import", 'files.import("./a"); files?.require("./a");'],
    ["a key called import", "const rows = { import: 1, export: from };"],
    [
      "a local export before other code",
      'export { a }\nconst from = "./a";\nexport const b = from',
    ],
    ["a computed path", "const a = import(path); const b = require(path);"],
    [
      "a path that goes on after its first string",
      'import("./a/" + x); require("./a/".concat(x)); import.defer("./a/" + x);',
    ],
    [
      "a path that goes on after its brackets",
      'import(("./a/") + x); require((("./a/")) + x); import(("./a/" as string) + x);',
    ],
    [
      "a template with a value",
      "import(`${'./a'}/b`); require(`./a/${name}`);",
    ],
  ])("extractModuleImports finds no import in %s", (_, source) => {
    expect(extractModuleImports(source, "src/example.ts")).toEqual([]);
  });

  test.each([
    ["inside a line", '<p>To export data from "Drive", click here.</p>'],
    ["between semicolons", '<p>Then; import data from "Drive"; or not.</p>'],
    ["after a tag", '<p><b />\nexport data from "Drive"\nnow</p>'],
  ])("extractModuleImports skips text in a tag %s", (_, tag) => {
    const source = `export const Help = () => ${tag};\n`;
    for (const file of ["src/help.tsx", "src/help.jsx", "src/help.js"]) {
      expect(extractModuleImports(source, file)).toEqual([]);
    }
  });

  test.each([
    'import later * as a from "./a";',
    'const b = 1;\nimport later * as a from "./a"\nconst c = 2;',
    'const b = 1; import later * as a from "./a";',
    'const b = 1 /* one\n two */ import later * as a from "./a" with { type: "json" };',
  ])("extractModuleImports reports an unknown form in TSX: %j", (source) => {
    expect(extractModuleImports(source, "src/example.tsx")).toEqual([
      { specifier: "./a", kind: "unknown-form" },
    ]);
  });

  test.each([
    ["a lone backtick in a tag", "<p>Press ` to open</p>"],
    ["an open comment in a tag", "<p>All of src/* counts</p>"],
    ["text in nested tags", "<p><b>`</b> or <i>/*</i> or <br /> `</p>"],
    ["text in a fragment", "<>`</>"],
    ["text in a tag with a dotted name", "<Menu.Item>`</Menu.Item>"],
    ["text beside a value", "<p>{a}`{/* ` */}</p>"],
    ["a backtick in an attribute", "<p title='`' {...a} b={<i>`</i>} c />"],
    ["a comment in a tag", "<p /* ` > */ id='a' // `\n>`</p>"],
    ["a tag with a type", "<List<Map<string, () => void>> a='b'>`</List>"],
    ["a tag after a generic function", "[<T,>(a: T) => a, <p>`</p>]"],
    ["a tag after a generic bound", "[<T extends A>(a: T) => a, <p>`</p>]"],
    ["a tag after a type", "a as { b: <T>(c: T) => T } && <p>`</p>"],
  ])("extractModuleImports reads an import after %s", (_, value) => {
    const source = `export default ${value};\nconst b = import("./b");\n`;
    expect(extractModuleImports(source, "src/example.tsx")).toEqual([
      { specifier: "./b", kind: "dynamic-import" },
    ]);
  });

  test("extractModuleImports takes no cast for a tag outside JSX", () => {
    const source = 'const a = <b>"</b>`"; const c = import("./b");';
    expect(extractModuleImports(source, "src/example.ts")).toEqual([
      { specifier: "./b", kind: "dynamic-import" },
    ]);
  });

  test("extractModuleImports reads the imports inside a tag", () => {
    const source =
      'const a = <A b={import("./b")}>import("./text") {import("./c")}</A>;';
    expect(
      extractModuleImports(source, "src/example.tsx").map((i) => i.specifier),
    ).toEqual(["./b", "./c"]);
  });

  test.each([
    ["if", "if (a.b(c)) /`/.test(d);"],
    ["while", "while (a) /`/.test(d);"],
    ["for", "for (const a of b) /`/.test(d);"],
    ["for await", "for await (const a of b) /`/.test(d);"],
    ["a block", "if (a) { b(); }\n/`/.test(d);"],
    ["the start of a template value", "const a = `${/[/*]/.test(d)}`;"],
    ["not", "const a = b\n!/`/.test(d);"],
  ])(
    "extractModuleImports reads an import after a regular expression that follows %s",
    (_, code) => {
      const source = `${code}\nconst b = import("./b");\n`;
      expect(extractModuleImports(source, "src/example.ts")).toEqual([
        { specifier: "./b", kind: "dynamic-import" },
      ]);
    },
  );

  test.each([
    ["brackets", "(a + b) / 2"],
    ["a call of a method named if", "a.if(b) / 2"],
    ["a value that isn't null", "a! / 2"],
    ["a property named in", "a.in / 2"],
    ["a private property named of", "this.#of / 2"],
    ["a template", "`${a}` / 2"],
    ["a list", "a[0] / 2"],
  ])(
    "extractModuleImports takes a slash after %s for a division",
    (_, code) => {
      const source = `const c = ${code}, d = import("./b"), e = 1 / 2;\n`;
      expect(extractModuleImports(source, "src/example.ts")).toEqual([
        { specifier: "./b", kind: "dynamic-import" },
      ]);
    },
  );

  it.effect(
    "follows a #name, a package's own name and an alias that tsconfig.json inherits, as TypeScript does",
    () => {
      const loop = (name: string, specifier: string, dir = "src") => ({
        [`${dir}/${name}.ts`]: `import { y } from "${specifier}";\nexport const x = y;\n`,
        [`${dir}/${name}-back.ts`]: `import { x } from "./${name}.ts";\nexport const y = x;\n`,
      });
      return withFixture(
        {
          "package.json": JSON.stringify({
            name: "core",
            imports: {
              "#exact": "./src/exact-back.ts",
              "#lib/deep/*": "./src/deep-*.ts",
              "#lib/*": "./src/*.ts",
              "#typed": {
                types: "./src/typed-back.d.ts",
                default: ["./src/typed-back.ts"],
              },
              "#blocked/*": null,
              "#package": "core",
            },
            exports: {
              ".": "./src/own-back.ts",
              "./sub/*": "./src/*.ts",
              "./built": "./dist/built-back.js",
              "./loop": "core/loop",
            },
          }),
          "tsconfig.json": JSON.stringify({
            extends: ["preset", "./config/base"],
          }),
          "node_modules/preset/tsconfig.json": JSON.stringify({
            compilerOptions: {
              rootDir: "${configDir}/lib",
              paths: { "@inherited/*": ["./gone/*"] },
            },
          }),
          "config/base.json": JSON.stringify({
            extends: "./paths.json",
            compilerOptions: { outDir: "../dist" },
          }),
          "config/paths.json": JSON.stringify({
            compilerOptions: {
              paths: {
                "@inherited/*": ["../src/*"],
                "@inherited/longer/*": ["../src/longest-*"],
                "@own/*": ["${configDir}/src/*"],
                "~/*": ["../src/*"],
                "@dist/*": ["../dist/*"],
              },
            },
          }),
          ...loop("exact", "#exact"),
          ...loop("pattern", "#lib/pattern-back"),
          ...loop("deep-pattern", "#lib/deep/pattern-back"),
          ...loop("typed", "#typed"),
          "src/typed-back.d.ts": "export const y: number;\n",
          ...loop("own", "core"),
          ...loop("subpath", "core/sub/subpath-back"),
          ...loop("built", "core/built", "lib"),
          "dist/built-back.js": "export const y = 1;\n",
          ...loop("inherited", "@inherited/inherited-back"),
          ...loop("longest", "@inherited/longer/back"),
          ...loop("template", "@own/template-back"),
          "src/package.ts": 'import "#package";\nimport "@dist/built-back";\n',
          "src/nothing.ts":
            'import "core/loop";\nimport "core/missing";\nimport "core-js";\nimport "#blocked/exact";\nimport "#missing";\n',
          "packages/app/tsconfig.json": JSON.stringify({
            compilerOptions: {
              outDir: "dist",
              paths: { "~/*": ["./src/*"] },
            },
          }),
          "packages/app/package.json": JSON.stringify({
            name: "app",
            imports: { "#outside": "./../outside.ts" },
            exports: {
              "./guessed": "./dist/guessed-back.js",
              "./declared": { types: "./dist/src/declared-back.d.ts" },
            },
          }),
          ...loop("guessed", "app/guessed", "packages/app/src"),
          ...loop("declared", "app/declared", "packages/app/src"),
          "packages/app/src/outside.ts": 'import "#outside";\n',
          "packages/outside.ts": 'import "./app/src/outside.ts";\n',
          "src/nested-back.ts": "export const y = 1;\n",
          ...loop("nested", "~/nested-back", "packages/app/src"),
          ...loop(
            "outer",
            "@own/../packages/app/src/outer-back",
            "packages/app/src",
          ),
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, {
              config: {
                zones: {
                  dist: "dist",
                  own: "src/own-back.ts",
                  package: "src/package.ts",
                },
                forbidden: [
                  { from: "package", to: "dist", rule: "via-alias" },
                  { from: "package", to: "own", rule: "via-package" },
                ],
              },
            });
            const cycle = (name: string, folder = "src") =>
              `${folder}/${name}-back.ts -> ${folder}/${name}.ts -> ${folder}/${name}-back.ts`;
            expect(report.cycles.map((found) => found.key)).toEqual([
              cycle("built", "lib"),
              cycle("declared", "packages/app/src"),
              cycle("guessed", "packages/app/src"),
              cycle("nested", "packages/app/src"),
              cycle("outer", "packages/app/src"),
              ...[
                "deep-pattern",
                "exact",
                "inherited",
                "longest",
                "own",
                "pattern",
                "subpath",
                "template",
                "typed",
              ].map((name) => cycle(name)),
            ]);
            expect(report.violations.map((violation) => violation.key)).toEqual(
              [
                "[via-alias] src/package.ts -> dist/built-back.js (@dist/built-back)",
                "[via-package] src/package.ts -> src/own-back.ts (#package)",
              ],
            );
          }),
      );
    },
  );

  it.effect("lets an alias win over a package with the same name", () =>
    withFixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            paths: {
              core: ["./packages/core/src/index.ts"],
              "core/*": ["./packages/core/src/*"],
              shipped: ["./packages/shipped/dist/index.js"],
              utils: ["./packages/app/src/utils.ts"],
            },
          },
        }),
        "packages/app/package.json": JSON.stringify({
          name: "app",
          dependencies: { core: "workspace:*", shipped: "workspace:*" },
        }),
        "packages/app/src/index.ts":
          'import "core";\nimport "core/secret";\nimport "shipped";\nimport "utils";\n',
        "packages/app/src/utils.ts": "export const a = 1;\n",
        "packages/core/package.json": JSON.stringify({
          name: "core",
          main: "./dist/index.js",
          dependencies: { app: "workspace:*" },
        }),
        "packages/core/dist/index.js": "export const a = 1;\n",
        "packages/core/src/index.ts":
          'import "./secret.ts";\nexport const a = 1;\n',
        "packages/core/src/secret.ts": 'import "core";\n',
        "packages/shipped/package.json": JSON.stringify({
          name: "shipped",
          exports: "./src/index.ts",
        }),
        "packages/shipped/dist/index.js": "export const a = 1;\n",
        "packages/shipped/src/index.ts": 'import "./inner.ts";\n',
        "packages/shipped/src/inner.ts": 'import "shipped";\n',
        "packages/utils/package.json": JSON.stringify({ name: "utils" }),
        "packages/utils/index.ts": "export const a = 1;\n",
      },
      (dir) =>
        Effect.gen(function* () {
          const report = yield* checkModuleBoundaries(dir);
          expect(report.cycles.map((cycle) => cycle.key)).toEqual([
            "packages/core/src/index.ts -> packages/core/src/secret.ts -> packages/core/src/index.ts",
            "packages/shipped/src/index.ts -> packages/shipped/src/inner.ts -> packages/shipped/src/index.ts",
          ]);
          expect(report.violations.map((violation) => violation.key)).toEqual([
            "[no-deep-internal-import] packages/app/src/index.ts -> packages/core/src/secret.ts (core/secret)",
          ]);
        }),
    ),
  );

  it.effect(
    "follows an alias from a config package that an install links, also in a linked checkout and in worktrees that use its node_modules",
    () => {
      const member = (name: string, other: string, preset: string) => ({
        [`packages/${name}/package.json`]: JSON.stringify({
          name: `@r/${name}`,
          exports: "./dist/index.js",
          dependencies: { [`@r/${other}`]: "workspace:*" },
        }),
        [`packages/${name}/tsconfig.json`]: JSON.stringify({
          extends: `@r/tsconfig/${preset}`,
        }),
        [`packages/${name}/src/index.ts`]: `import "@r/${other}";\n`,
      });
      return withFixture(
        {
          "repo/package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "repo/node_modules/@r/.keep": "",
          ...Object.fromEntries(
            Object.entries({
              "packages/tsconfig/package.json": JSON.stringify({
                name: "@r/tsconfig",
                exports: { "./shared": "./base.json" },
              }),
              "packages/tsconfig/base.json": JSON.stringify({
                compilerOptions: {
                  paths: {
                    "@r/a": ["../a/src/index.ts"],
                    "@r/b": ["../b/src/index.ts"],
                  },
                },
              }),
              ...member("a", "b", "base.json"),
              ...member("b", "a", "shared"),
            }).map(([file, text]) => [`repo/${file}`, text]),
          ),
        },
        (dir) =>
          Effect.gen(function* () {
            const repo = path.join(dir, "repo");
            const link = path.join(dir, "deeper", "link");
            const tree = path.join(dir, "tree");
            const inner = path.join(repo, ".worktrees", "inner");
            const each = path.join(dir, "each");
            yield* Effect.promise(async () => {
              for (const name of ["a", "b", "tsconfig"]) {
                await fs.symlink(
                  `../../packages/${name}`,
                  path.join(repo, "node_modules", "@r", name),
                );
              }
              await fs.mkdir(path.dirname(link));
              await fs.symlink(repo, link);
              for (const copy of [tree, inner, each]) {
                await fs.cp(
                  path.join(repo, "packages"),
                  path.join(copy, "packages"),
                  { recursive: true },
                );
                await fs.copyFile(
                  path.join(repo, "package.json"),
                  path.join(copy, "package.json"),
                );
                await fs.writeFile(path.join(copy, ".git"), "gitdir: x\n");
              }
              await fs.symlink(
                "../repo/node_modules",
                path.join(tree, "node_modules"),
              );
              for (const name of ["a", "b"]) {
                const modules = path.join("packages", name, "node_modules");
                await fs.mkdir(path.join(repo, modules, "@r"), {
                  recursive: true,
                });
                await fs.symlink(
                  "../../../tsconfig",
                  path.join(repo, modules, "@r", "tsconfig"),
                );
                await fs.symlink(
                  path.join(repo, modules),
                  path.join(each, modules),
                );
              }
            });
            for (const root of [repo, link, tree, inner, each]) {
              const report = yield* checkModuleBoundaries(root);
              expect(report.cycles.map((cycle) => cycle.key)).toEqual([
                "packages/a/src/index.ts -> packages/b/src/index.ts -> packages/a/src/index.ts",
              ]);
              expect(report.violations).toEqual([]);
            }
          }),
      );
    },
  );

  it.effect(
    "takes the first source that an alias names, the import condition of exports and the longer of two patterns",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({
            name: "core",
            imports: { "#*": "./src/*.ts", "#*.js": "./src/*.ts" },
            exports: {
              ".": { require: "./src/index.cts", import: "./src/index.js" },
            },
          }),
          "tsconfig.json": JSON.stringify({
            compilerOptions: {
              paths: {
                "@/*": ["./dist/*", "./src/*", "./*"],
                "typed/*": ["./types/*.d.ts", "./src/*"],
                "built/*": ["./dist/*", "./types/*.d.ts"],
              },
            },
          }),
          "config.ts": "export const a = 1;\n",
          "dist/config.js": "export const a = 1;\n",
          "src/config.js": 'import "./env.ts";\n',
          "src/env.ts": 'import "@/config";\n',
          "src/index.cts": "export const a = 1;\n",
          "src/index.js": 'import "./own.js";\n',
          "src/own.js": 'import "core";\n',
          "src/a.ts": 'import "#b.js";\n',
          "src/b.ts": 'import "#a";\n',
          "types/declared.d.ts": "export const a: number;\n",
          "shipped/package.json": JSON.stringify({
            main: "./dist/index.js",
            types: "./dist/index.d.ts",
          }),
          "shipped/dist/index.js": "export const a = 1;\n",
          "shipped/dist/index.d.ts": "export const a: number;\n",
          "src/shipped.ts": 'import "../shipped";\nimport "built/config";\n',
          "types/config.d.ts": "export const a: number;\n",
          "src/declared.js": 'import "./declared-back.ts";\n',
          "src/declared-back.ts": 'import "typed/declared";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, {
              config: {
                zones: { src: "src", shipped: "shipped", types: "types" },
                forbidden: [
                  { from: "src", to: "shipped", rule: "shipped" },
                  { from: "src", to: "types", rule: "declared" },
                ],
              },
            });
            expect(report.violations.map((violation) => violation.key)).toEqual(
              [
                "[declared] src/shipped.ts -> types/config.d.ts (built/config)",
                "[shipped] src/shipped.ts -> shipped/dist/index.js (../shipped)",
              ],
            );
            expect(report.cycles.map((cycle) => cycle.key)).toEqual([
              "src/a.ts -> src/b.ts -> src/a.ts",
              "src/config.js -> src/env.ts -> src/config.js",
              "src/declared-back.ts -> src/declared.js -> src/declared-back.ts",
              "src/index.js -> src/own.js -> src/index.js",
            ]);
          }),
      ),
  );

  const keysOf = (report: ModuleBoundaryReport) => ({
    violations: report.violations.map(({ key }) => key),
    cycles: report.cycles.map(({ key }) => key),
  });

  it.effect(
    "allows a name that a pattern of exports matches, before and after a build",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "tsconfig.json": JSON.stringify({
            compilerOptions: { paths: { "core/*": ["./packages/core/src/*"] } },
          }),
          "packages/core/package.json": JSON.stringify({
            name: "core",
            exports: {
              "./*": "./dist/*.js",
              "./internal/*": null,
              "./secret": null,
            },
          }),
          "packages/core/src/a.ts": "export const a = 1;\n",
          "packages/core/internal/a.ts": "export const a = 1;\n",
          "packages/app/package.json": JSON.stringify({
            name: "app",
            dependencies: { core: "workspace:*" },
          }),
          "packages/app/src/i.ts": [
            "core/a",
            "core/generated",
            "core/internal/a",
            "core/secret",
            "core/src/a",
          ]
            .map((name) => `import "${name}";\n`)
            .join(""),
        },
        (dir) =>
          Effect.gen(function* () {
            const deep = (to: string, name: string) =>
              `[no-deep-internal-import] packages/app/src/i.ts -> packages/core/${to} (${name})`;
            const expected = {
              violations: [
                deep("internal/a.ts", "core/internal/a"),
                deep("secret", "core/secret"),
                deep("src/a.ts", "core/src/a"),
              ],
              cycles: [],
            };
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
            const dist = path.join(dir, "packages", "core", "dist");
            yield* Effect.promise(async () => {
              await fs.mkdir(dist);
              await fs.writeFile(path.join(dist, "a.js"), "");
              await fs.writeFile(path.join(dist, "generated.js"), "");
            });
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
          }),
      ),
  );

  it.effect("finds the packages that only pnpm-workspace.yaml lists", () => {
    const member = (name: string, other: string) => ({
      [`packages/${name}/package.json`]: JSON.stringify({
        name,
        exports: "./src/index.ts",
        dependencies: { [other]: "workspace:*" },
      }),
      [`packages/${name}/src/index.ts`]: `import "${other}";\nimport "${other}/src/inner";\n`,
      [`packages/${name}/src/inner.ts`]: "",
    });
    return withFixture(
      {
        "package.json": JSON.stringify({ workspaces: ["tools"] }),
        "pnpm-workspace.yaml":
          "# Packages\npackages:\n  - 'packages/*' # all\n  - '!packages/old'\ncatalog:\n  effect: ^4.2.2\n",
        "tools/package.json": JSON.stringify({ name: "tools" }),
        "src/own.ts": 'import "./other";\n',
        "src/other.ts": 'import "./own";\n',
        ...member("a", "b"),
        ...member("b", "a"),
        ...member("old", "a"),
      },
      (dir) =>
        Effect.gen(function* () {
          const report = yield* checkModuleBoundaries(dir);
          expect(report.workspacesDetected).toBe(3);
          expect(keysOf(report)).toEqual({
            violations: [
              "[no-deep-internal-import] packages/a/src/index.ts -> packages/b/src/inner.ts (b/src/inner)",
              "[no-deep-internal-import] packages/b/src/index.ts -> packages/a/src/inner.ts (a/src/inner)",
            ],
            cycles: [
              "packages/a/src/index.ts -> packages/b/src/index.ts -> packages/a/src/index.ts",
              "src/other.ts -> src/own.ts -> src/other.ts",
            ],
          });

          const list = path.join(dir, "pnpm-workspace.yaml");
          yield* Effect.promise(() => fs.writeFile(list, "packages: [a\n"));
          const error = yield* Effect.flip(checkModuleBoundaries(dir));
          expect(error.message).toContain("pnpm-workspace.yaml: ");
        }),
    );
  });

  it.effect(
    "takes no linked folder, build output or folder outside the root for a package",
    () => {
      const names = ["repo/packages/a", "repo/packages/dist", "outside", "far"];
      return withFixture(
        {
          "repo/package.json": JSON.stringify({
            workspaces: ["packages/*", "packages/far", "../outside"],
          }),
          ...Object.fromEntries(
            names.map((name) => [
              `${name}/package.json`,
              JSON.stringify({ name: path.basename(name) }),
            ]),
          ),
        },
        (dir) =>
          Effect.gen(function* () {
            const repo = path.join(dir, "repo");
            yield* Effect.promise(() =>
              fs.symlink(
                path.join(dir, "far"),
                path.join(repo, "packages", "far"),
                "junction",
              ),
            );
            const report = yield* checkModuleBoundaries(repo);
            expect(report.workspacesDetected).toBe(1);
          }),
      );
    },
  );

  it.effect("follows the source and the node condition of a package", () =>
    withFixture(
      {
        "package.json": JSON.stringify({
          name: "core",
          imports: {
            "#db": { node: "./src/db-node.ts", default: "./src/db.ts" },
          },
          exports: {
            types: "./lib/index.d.ts",
            import: "./lib/index.js",
            source: "./src/index.ts",
          },
        }),
        "lib/index.js": "",
        "lib/index.d.ts": "",
        "src/index.ts": 'import "./own.ts";\n',
        "src/own.ts": 'import "core";\n',
        "src/db.ts": "",
        "src/db-node.ts": 'import "./use.ts";\n',
        "src/use.ts": 'import "#db";\n',
      },
      (dir) =>
        Effect.gen(function* () {
          expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
            "src/db-node.ts -> src/use.ts -> src/db-node.ts",
            "src/index.ts -> src/own.ts -> src/index.ts",
          ]);
        }),
    ),
  );

  it.effect(
    "allows a name that exports leads to by a list or by another condition",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/core/package.json": JSON.stringify({
            name: "core",
            exports: {
              "./*": ["./src/*.tsx", "./src/*.ts"],
              "./node": { node: "./src/on-node.ts" },
              "./list": ["./src/listed.ts"],
            },
          }),
          "packages/core/src/plain.ts": 'import "app";\n',
          "packages/core/src/on-node.ts": "",
          "packages/core/src/listed.ts": "",
          "packages/app/package.json": JSON.stringify({
            name: "app",
            exports: "./index.ts",
            dependencies: { core: "workspace:*" },
          }),
          "packages/app/index.ts":
            'import "core/plain";\nimport "core/node";\nimport "core/list";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, {
              config: { enforcePackageJsonDag: false },
            });
            expect(keysOf(report)).toEqual({
              violations: [],
              cycles: [
                "packages/app/index.ts -> packages/core/src/plain.ts -> packages/app/index.ts",
              ],
            });
          }),
      ),
  );

  it.effect(
    "follows a name of another package to the source behind a condition of one's own",
    () => {
      const member = (name: string, other: string) => ({
        [`packages/${name}/package.json`]: JSON.stringify({
          name,
          exports: {
            ".": {
              types: "./dist/index.d.ts",
              development: "./src/index.ts",
              default: "./dist/index.js",
            },
            "./parts/*": {
              types: "./dist/*.d.ts",
              development: "./src/*.ts",
            },
          },
          dependencies: { [other]: "workspace:*" },
        }),
        [`packages/${name}/src/index.ts`]: `import "${other}";\n`,
        [`packages/${name}/src/part.ts`]: `import "${other}/parts/part";\nimport "@built/${other}";\n`,
        [`packages/${name}/dist/index.js`]: "",
        [`packages/${name}/dist/index.d.ts`]: "",
        [`packages/${name}/dist/part.d.ts`]: "",
      });
      return withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "tsconfig.json": JSON.stringify({
            compilerOptions: {
              paths: { "@built/*": ["./packages/*/dist/index.d.ts"] },
            },
          }),
          ...member("a", "b"),
          ...member("b", "a"),
        },
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual({
              // An alias to another file that `exports` names stays allowed.
              violations: [],
              cycles: [
                "packages/a/src/index.ts -> packages/b/src/index.ts -> packages/a/src/index.ts",
                "packages/a/src/part.ts -> packages/b/src/part.ts -> packages/a/src/part.ts",
              ],
            });
          }),
      );
    },
  );

  it.effect(
    "follows built packages that import each other by name to their sources, before and after a build",
    () => {
      const member = (
        name: string,
        other: string,
        fields: Record<string, unknown>,
      ) => ({
        [`packages/${name}/package.json`]: JSON.stringify({
          name,
          ...fields,
          dependencies: { [other]: "workspace:*" },
        }),
        [`packages/${name}/tsconfig.json`]: JSON.stringify({
          compilerOptions: { outDir: "lib", rootDir: "src" },
        }),
        [`packages/${name}/src/index.ts`]: `import "${other}";\n`,
      });
      const deep = (name: string, other: string) => ({
        [`packages/${name}/src/part.ts`]: `import "${other}/part";\n`,
      });
      const exports = { ".": "./lib/index.js", "./*": "./lib/*.js" };
      return withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          ...member("a", "b", { exports }),
          ...member("b", "a", { exports }),
          ...deep("a", "b"),
          ...deep("b", "a"),
          ...member("c", "d", { main: "./lib/index.js" }),
          ...member("d", "c", { main: "./lib/index.js" }),
          "packages/a/src/inner.ts": 'import "b/src/part";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const cycle = (a: string, b: string, file: string) =>
              `packages/${a}/src/${file} -> packages/${b}/src/${file} -> packages/${a}/src/${file}`;
            const expected = {
              violations: [
                "[no-deep-internal-import] packages/a/src/inner.ts -> packages/b/src/part.ts (b/src/part)",
              ],
              cycles: [
                cycle("a", "b", "index.ts"),
                cycle("a", "b", "part.ts"),
                cycle("c", "d", "index.ts"),
              ],
            };
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
            yield* Effect.promise(async () => {
              for (const name of ["a", "b", "c", "d"]) {
                const lib = path.join(dir, "packages", name, "lib");
                await fs.mkdir(lib);
                for (const file of ["index.js", "index.d.ts", "part.js"]) {
                  await fs.writeFile(path.join(lib, file), "");
                }
              }
            });
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
          }),
      );
    },
  );

  it.effect(
    "keeps a name deep that reaches a source by its folders, when the output folder has no rootDir",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/core/package.json": JSON.stringify({
            name: "core",
            exports: { "./*": "./dist/*.js" },
          }),
          "packages/core/tsconfig.json": JSON.stringify({
            compilerOptions: { outDir: "dist" },
          }),
          "packages/core/src/a.ts": "",
          "packages/app/package.json": JSON.stringify({
            name: "app",
            dependencies: { core: "workspace:*" },
          }),
          "packages/app/src/i.ts": 'import "core/a";\nimport "core/src/a";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            expect(
              keysOf(yield* checkModuleBoundaries(dir)).violations,
            ).toEqual([
              "[no-deep-internal-import] packages/app/src/i.ts -> packages/core/src/a.ts (core/src/a)",
            ]);
          }),
      ),
  );

  it.effect(
    "allows a name that a pattern of exports leads to the same file as its folders do",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/core/package.json": JSON.stringify({
            name: "core",
            exports: { "./src/*": "./src/*.ts" },
          }),
          "packages/core/src/a.ts": "",
          "packages/core/inner.ts": "",
          "packages/app/package.json": JSON.stringify({
            name: "app",
            dependencies: { core: "workspace:*" },
          }),
          "packages/app/src/i.ts":
            'import "core/src/a";\nimport "core/inner";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            expect(
              keysOf(yield* checkModuleBoundaries(dir)).violations,
            ).toEqual([
              "[no-deep-internal-import] packages/app/src/i.ts -> packages/core/inner.ts (core/inner)",
            ]);
          }),
      ),
  );

  it.effect("fails when scanRoots names a missing folder or a file", () =>
    withFixture({ "src/a.ts": "" }, (dir) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => fs.realpath(dir));
        const check = (...scanRoots: ReadonlyArray<string>) =>
          checkModuleBoundaries(dir, { config: { scanRoots } });
        for (const wrong of ["scr", "src/a.ts"]) {
          const error = yield* Effect.flip(check("src", wrong));
          expect(error.message).toBe(
            `"scanRoots" names what is missing or no readable folder in ${root}: "${wrong}"`,
          );
        }
        expect(yield* check("src")).toMatchObject({
          filesScanned: 1,
          warnings: [],
          exitCode: 0,
        });
      }),
    ),
  );

  it.effect(
    "fails when forbidden names neither a zone nor a package, and takes both and other",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/core/package.json": JSON.stringify({ name: "@r/core" }),
          "packages/core/index.ts": 'import "../../tools/a.ts";\n',
          "tools/a.ts": "",
          "ui/a.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            const check = (from: string, to: string) =>
              checkModuleBoundaries(dir, {
                config: {
                  zones: { ui: "ui" },
                  forbidden: [
                    { from: "ui", to: "@r/core", rule: "known" },
                    { from, to, rule: "second" },
                  ],
                },
              });
            const error = yield* Effect.flip(check("ui", "@r/cor"));
            expect(error.message).toBe(
              '"forbidden" names "@r/cor", but only these zones and packages exist: "ui", "@r/core", "other"',
            );
            const report = yield* check("@r/core", "other");
            expect(keysOf(report).violations).toEqual([
              "[second] packages/core/index.ts -> tools/a.ts (../../tools/a.ts)",
            ]);
          }),
      ),
  );

  it.effect(
    "warns about each tsconfig.json that it can't read whole, and still passes",
    () =>
      withFixture(
        {
          "tsconfig.json": JSON.stringify({
            extends: ["./config/base.json", "preset/strict"],
          }),
          "config/base.json": JSON.stringify({ extends: "./gone.json" }),
          "src/a.ts": 'import "@/b";\n',
          "src/b.ts": "",
          "src/broken/tsconfig.json": "{ nope",
          "src/broken/a.ts": "",
          "src/alone/tsconfig.json": JSON.stringify({ extends: "./gone.json" }),
          "src/alone/a.ts": "",
          "src/fine/tsconfig.json": "{}",
          "src/fine/a.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir);
            expect(report.exitCode).toBe(0);
            expect(report.warnings).toEqual([
              'tsconfig.json extends "./gone.json", "preset/strict", which can\'t be read. Any import through "paths" or "outDir" from there went unchecked.',
              'src/alone/tsconfig.json extends "./gone.json", which can\'t be read. Any import through "paths" or "outDir" from there went unchecked.',
              expect.stringMatching(
                /^src\/broken\/tsconfig\.json can't be read \(.+\)\. Any import through "paths" or "outDir" from there went unchecked\.$/u,
              ),
            ]);
          }),
      ),
  );

  test.each([
    ["text", []],
    ["JSON", ["--json"]],
    ["a new baseline", ["--write-baseline", "baseline.json"]],
  ])("CLI warns on stderr when it finds no file, with %s", async (_, args) => {
    const dir = await makeFixture({ "package.json": "{}" });
    try {
      const ran = spawnSync(
        process.execPath,
        [path.join(ROOT, "dist", "module-boundaries-bin.js"), ...args, "."],
        { cwd: dir, encoding: "utf8" },
      );
      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      expect(ran.stderr).toBe(
        "WARN no source file found in src, packages, apps, lib, so nothing was checked.\n",
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.effect.each<[string, string, Record<string, unknown>]>([
    ["the tsconfig field", "preset", { tsconfig: "./configs/base.json" }],
    [
      "exports of the package",
      "preset",
      { exports: { ".": "./configs/base.json" } },
    ],
    [
      "a pattern in exports",
      "@org/preset/base",
      { exports: { "./*": "./configs/*.json" } },
    ],
    [
      "a condition in exports",
      "@org/preset/base.json",
      { exports: { "./base.json": { default: "./configs/base.json" } } },
    ],
    [
      "tsconfig.json beside a script in exports",
      "preset",
      { exports: "./index.js" },
    ],
  ])("follows extends through %s", ([_name, specifier, fields]) => {
    const folder = `node_modules/${specifier.replace(/\/base.*/u, "")}`;
    const paths = { "@/*": ["${configDir}/src/*"] };
    const config = JSON.stringify({ compilerOptions: { paths } });
    const isPlain = fields["exports"] === "./index.js";
    return withFixture(
      {
        "package.json": "{}",
        "tsconfig.json": JSON.stringify({ extends: specifier }),
        [`${folder}/package.json`]: JSON.stringify(fields),
        [`${folder}/index.js`]: "",
        [`${folder}/tsconfig.json`]: isPlain ? config : "{}",
        [`${folder}/configs/base.json`]: isPlain ? "{}" : config,
        "src/a.ts": 'import "./b.ts";\n',
        "src/b.ts": 'import "@/a";\n',
      },
      (dir) =>
        Effect.gen(function* () {
          expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
            "src/a.ts -> src/b.ts -> src/a.ts",
          ]);
        }),
    );
  });

  it.effect("finds a preset that lies many folders above tsconfig.json", () => {
    const deep = "src/1/2/3/4/5/6/7/8";
    return withFixture(
      {
        "node_modules/preset/tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@/*": ["${configDir}/*"] } },
        }),
        [`${deep}/tsconfig.json`]: JSON.stringify({ extends: "preset" }),
        [`${deep}/a.ts`]: 'import "./b.ts";\n',
        [`${deep}/b.ts`]: 'import "@/a";\n',
      },
      (dir) =>
        Effect.gen(function* () {
          expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
            `${deep}/a.ts -> ${deep}/b.ts -> ${deep}/a.ts`,
          ]);
        }),
    );
  });

  it.effect("lets an alias that leads out of the root win over a package", () =>
    withFixture(
      {
        "web/package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "web/packages/api/package.json": JSON.stringify({ name: "@r/api" }),
        "web/packages/app/package.json": JSON.stringify({ name: "app" }),
        "web/packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@r/api/*": ["../../../backend/*"] } },
        }),
        "web/packages/app/src/index.ts": 'import "@r/api/types";\n',
        "backend/types.ts": "",
      },
      (dir) =>
        Effect.gen(function* () {
          const report = yield* checkModuleBoundaries(path.join(dir, "web"));
          expect(keysOf(report)).toEqual({ violations: [], cycles: [] });
        }),
    ),
  );

  it.effect("reports the same before and after a build into any folder", () => {
    const folders = ["build", "lib", "out"];
    return withFixture(
      {
        "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@/*": ["./packages/*"] } },
        }),
        "packages/app/package.json": JSON.stringify({ name: "app" }),
        "packages/app/src/index.ts": folders
          .map((name) => `import "@/${name}";\n`)
          .join(""),
        ...Object.fromEntries(
          folders.flatMap((name) => [
            [
              `packages/${name}/package.json`,
              JSON.stringify({
                name,
                main: `./${name}/index.js`,
                types: "./src/index.ts",
                exports: "./src/index.ts",
              }),
            ],
            [`packages/${name}/src/index.ts`, "export const a = 1;\n"],
          ]),
        ),
      },
      (dir) =>
        Effect.gen(function* () {
          const keys = (report: ModuleBoundaryReport) =>
            report.violations.map((violation) => violation.key);
          const before = keys(yield* checkModuleBoundaries(dir));
          for (const name of folders) {
            const built = path.join(dir, "packages", name, name);
            yield* Effect.promise(() => fs.mkdir(built));
            yield* Effect.promise(() =>
              fs.writeFile(
                path.join(built, "index.js"),
                "export const a = 1;\n",
              ),
            );
          }
          expect(keys(yield* checkModuleBoundaries(dir))).toEqual(before);
          expect(before).toEqual(
            folders.map(
              (name) =>
                `[no-cross-seam-leak] packages/app/src/index.ts -> packages/${name}/src/index.ts (@/${name})`,
            ),
          );
        }),
    );
  });

  it.effect(
    "follows imports through a byte order mark, import defer and the package.json of a folder, and reports a form that it can't read",
    () => {
      const loop = (name: string, statement: string) => ({
        [`src/${name}.ts`]: `${statement}\nexport const x = 1;\n`,
        [`src/${name}-back.ts`]: `import { x } from "./${name}.ts";\nexport const y = x;\n`,
      });
      const folder = (name: string, manifest: object, entry: string) => ({
        ...loop(name, `import { y } from "./${name}-folder";`),
        [`src/${name}-folder/package.json`]: JSON.stringify(manifest),
        [`src/${name}-folder/${entry}`]: `export { y } from "${"../".repeat(entry.split("/").length)}${name}-back.ts";\n`,
      });
      return withFixture(
        {
          "package.json": JSON.stringify({ name: "import-forms" }),
          ...loop("bom", '\uFEFFimport { y } from "./bom-back.ts";'),
          ...loop("defer", 'import defer * as y from "./defer-back.ts";'),
          ...folder("main", { main: "./entry.ts" }, "entry.ts"),
          ...folder("nested", { main: "lib" }, "lib/index.ts"),
          ...folder("module", { module: "./entry.ts" }, "entry.ts"),
          ...folder("types", { types: "./entry.ts" }, "entry.ts"),
          ...folder("gone", { main: "./gone.ts" }, "index.ts"),
          ...folder("both", { main: "./entry.ts" }, "entry.ts"),
          "src/both-folder/index.ts": "export const y = 1;\n",
          ...folder("declared", { types: "./index.d.ts" }, "index.js"),
          "src/declared-folder/index.d.ts": "export const y: number;\n",
          ...folder(
            "built",
            { main: "./dist/index.js", types: "./src/index.ts" },
            "src/index.ts",
          ),
          "src/built-folder/dist/index.js": "export const y = 1;\n",
          ...folder("script", { main: "./dist/index.js" }, "index.js"),
          "src/script-folder/dist/index.js": "export const y = 1;\n",
          ...folder("jsx", {}, "index.jsx"),
          ...folder("cts", {}, "index.cts"),
          ...folder("cjs", {}, "index.cjs"),
          "src/later.ts": 'import later * as y from "./bom.ts";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir);
            expect(report.cycles.map((cycle) => cycle.key)).toEqual([
              "src/bom-back.ts -> src/bom.ts -> src/bom-back.ts",
              "src/both-back.ts -> src/both.ts -> src/both-folder/entry.ts -> src/both-back.ts",
              "src/built-back.ts -> src/built.ts -> src/built-folder/src/index.ts -> src/built-back.ts",
              "src/cjs-back.ts -> src/cjs.ts -> src/cjs-folder/index.cjs -> src/cjs-back.ts",
              "src/cts-back.ts -> src/cts.ts -> src/cts-folder/index.cts -> src/cts-back.ts",
              "src/declared-back.ts -> src/declared.ts -> src/declared-folder/index.js -> src/declared-back.ts",
              "src/defer-back.ts -> src/defer.ts -> src/defer-back.ts",
              "src/gone-back.ts -> src/gone.ts -> src/gone-folder/index.ts -> src/gone-back.ts",
              "src/jsx-back.ts -> src/jsx.ts -> src/jsx-folder/index.jsx -> src/jsx-back.ts",
              "src/main-back.ts -> src/main.ts -> src/main-folder/entry.ts -> src/main-back.ts",
              "src/module-back.ts -> src/module.ts -> src/module-folder/entry.ts -> src/module-back.ts",
              "src/nested-back.ts -> src/nested.ts -> src/nested-folder/lib/index.ts -> src/nested-back.ts",
              "src/script-back.ts -> src/script.ts -> src/script-folder/index.js -> src/script-back.ts",
              "src/types-back.ts -> src/types.ts -> src/types-folder/entry.ts -> src/types-back.ts",
            ]);
            expect(report.violations.map((violation) => violation.key)).toEqual(
              ["[unknown-import-form] src/later.ts -> ./bom.ts (./bom.ts)"],
            );
            expect(report.exitCode).toBe(1);
          }),
      );
    },
  );

  it.effect(
    "finds the entry of a package that has no exports and no main, also behind an alias and after a build",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "tsconfig.json": JSON.stringify({
            compilerOptions: {
              paths: {
                "@built": ["./packages/built"],
                "@plain": ["./packages/plain"],
                "@typed": ["./packages/typed"],
              },
            },
          }),
          "packages/app/package.json": JSON.stringify({
            name: "app",
            dependencies: {
              built: "workspace:*",
              plain: "workspace:*",
              typed: "workspace:*",
            },
          }),
          "packages/app/src/index.ts":
            'import "module-only";\nimport "index-only";\nimport "sqlite";\nimport "@built";\nimport "@plain";\nimport "@typed";\n',
          "packages/module-only/package.json": JSON.stringify({
            name: "module-only",
            module: "./src/index.ts",
          }),
          "packages/module-only/src/index.ts": "export const a = 1;\n",
          "packages/index-only/package.json": JSON.stringify({
            name: "index-only",
          }),
          "packages/index-only/index.ts": "export const a = 1;\n",
          // Only `node:sqlite` is built in.
          "packages/sqlite/package.json": JSON.stringify({ name: "sqlite" }),
          "packages/sqlite/index.ts": "export const a = 1;\n",
          "packages/built/package.json": JSON.stringify({
            name: "built",
            main: "./dist/index.js",
            types: "./src/index.ts",
            exports: { ".": "./src/index.ts" },
          }),
          "packages/built/src/index.ts": "export const a = 1;\n",
          "packages/built/dist/index.js": "export const a = 1;\n",
          "packages/plain/package.json": JSON.stringify({
            name: "plain",
            main: "./dist/index.js",
            types: "./src/index.ts",
          }),
          "packages/plain/src/index.ts": "export const a = 1;\n",
          "packages/plain/dist/index.js": "export const a = 1;\n",
          "packages/typed/package.json": JSON.stringify({
            name: "typed",
            main: "./dist/index.js",
            types: "./index.d.ts",
          }),
          "packages/typed/index.d.ts": "export const a: number;\n",
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir);
            expect(report.violations.map((violation) => violation.key)).toEqual(
              [
                "[no-cross-seam-leak] packages/app/src/index.ts -> packages/index-only/index.ts (index-only)",
                "[no-cross-seam-leak] packages/app/src/index.ts -> packages/module-only/src/index.ts (module-only)",
                "[no-cross-seam-leak] packages/app/src/index.ts -> packages/sqlite/index.ts (sqlite)",
              ],
            );
          }),
      ),
  );

  it.effect(
    "supports object-form workspaces, nested globs, and JSONC tsconfig.json wildcard paths, and leaves out nested checkouts",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({
            name: "ws-root",
            private: true,
            workspaces: {
              packages: ["packages/*", "apps/*/*", "vendor/**"],
            },
          }),
          // The scanned root is a checkout too, and is still scanned.
          ".git": "gitdir: /elsewhere\n",
          // JSONC with UTF-8 BOM, comments, trailing commas, and wildcard path aliases.
          "tsconfig.json": [
            "\uFEFF{",
            "  // Path aliases with comments and trailing commas",
            '  "compilerOptions": {',
            '    "baseUrl": ".",',
            '    "paths": {',
            '      "@core": ["packages/core/src/index.ts"],',
            '      "@core/*": ["packages/core/src/*"],',
            '      "@acme/inner": ["vendor/mono/packages/inner/src/index.ts"],',
            "    },",
            "  },",
            "}",
          ].join("\n"),
          "packages/core/package.json": JSON.stringify({
            name: "@acme/core",
            exports: { ".": "./src/index.ts" },
          }),
          "packages/core/src/index.ts":
            'export { secret } from "./internal.ts";\n',
          "packages/core/src/internal.ts": "export const secret = 42;\n",
          "packages/billing/package.json": JSON.stringify({
            name: "@acme/billing",
            exports: { ".": "./src/index.ts" },
          }),
          "packages/billing/src/index.ts": "export const bill = 1;\n",
          "apps/web/portal/package.json": JSON.stringify({
            name: "@acme/portal",
            dependencies: {
              "@acme/core": "workspace:*",
              "@acme/inner": "workspace:*",
            },
          }),
          "apps/web/portal/src/ok.ts":
            'import { secret } from "@acme/core";\nexport const ok = secret;\n',
          "apps/web/portal/src/bad.ts": [
            'import { secret as deepAlias } from "@core/internal";',
            'import { secret as deepRel } from "../../../../packages/core/src/internal.ts";',
            'import { bill } from "@acme/billing";',
            "export const bad = deepAlias + deepRel + bill;",
            "",
          ].join("\n"),
          // A submodule that is a workspace package and holds another one.
          "vendor/mono/.git": "gitdir: /elsewhere\n",
          "vendor/mono/package.json": JSON.stringify({ name: "@acme/mono" }),
          "vendor/mono/src/index.ts":
            'import { bill } from "@acme/billing";\nexport const m = bill;\n',
          "vendor/mono/packages/inner/package.json": JSON.stringify({
            name: "@acme/inner",
            exports: { ".": "./src/index.ts" },
          }),
          "vendor/mono/packages/inner/src/index.ts":
            'import { bill } from "@acme/billing";\nexport const o = bill;\n',
          "vendor/mono/packages/inner/src/internal.ts":
            "export const hidden = 1;\n",
          "apps/web/portal/src/submodule.ts": [
            'import { o } from "@acme/inner";',
            'import { hidden } from "../../../../vendor/mono/packages/inner/src/internal.ts";',
            "export const h = o + hidden;",
            "",
          ].join("\n"),
          "packages/core/src/vendored/.git": "gitdir: /elsewhere\n",
          "packages/core/src/vendored/bad.ts":
            'import { bill } from "@acme/billing";\nexport const v = bill;\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, { strict: true });
            expect(report.workspacesDetected).toBe(5);
            expect(report.exitCode).toBe(1);
            const rules = report.violations.map(
              (v) => `${v.rule}:${v.specifier}`,
            );
            expect(rules).toContain("no-deep-internal-import:@core/internal");
            expect(rules).toContain(
              "no-deep-internal-import:../../../../packages/core/src/internal.ts",
            );
            expect(rules).toContain("no-cross-seam-leak:@acme/billing");
            // A submodule's package binds its importers, but its own files are not checked here.
            expect(
              report.violations
                .filter((v) => v.from.endsWith("submodule.ts"))
                .map((v) => `${v.rule}:${v.specifier}`),
            ).toEqual([
              "no-deep-internal-import:../../../../vendor/mono/packages/inner/src/internal.ts",
            ]);
            expect(
              report.violations.filter(
                (v) =>
                  v.from.includes("vendored") || v.from.startsWith("vendor/"),
              ),
            ).toEqual([]);
            // Allowed declared export via @acme/core produces no violation.
            expect(
              report.violations.some((v) => v.specifier === "@acme/core"),
            ).toBe(false);
          }),
      ),
  );

  it.effect(
    "reports Tarjan SCCs + canonicalized elementary cycles and supports --runtime-only for type-only cycles",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ name: "cycle-repo" }),
          "src/z.ts": 'import { a } from "./a.ts";\nexport const z = a + 1;\n',
          "src/a.ts":
            'import type { ZType } from "./z.ts";\nexport const a = 1;\nexport type AType = ZType;\n',
          "src/m1.ts":
            'import { type M2T, m2 } from "./m2.ts";\nexport const m1 = m2;\nexport type M1T = M2T;\n',
          "src/m2.ts":
            'import { m1 } from "./m1.ts";\nexport const m2 = m1;\nexport type M2T = number;\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const allEdges = yield* checkModuleBoundaries(dir, {
              runtimeOnly: false,
            });
            expect(allEdges.exitCode).toBe(1);
            expect(allEdges.cycles.map((c) => c.key)).toEqual([
              "src/a.ts -> src/z.ts -> src/a.ts",
              "src/m1.ts -> src/m2.ts -> src/m1.ts",
            ]);
            expect(allEdges.sccs.map((s) => s.key)).toEqual([
              "src/a.ts | src/z.ts",
              "src/m1.ts | src/m2.ts",
            ]);

            const runtimeOnly = yield* checkModuleBoundaries(dir, {
              runtimeOnly: true,
            });
            expect(runtimeOnly.exitCode).toBe(1);
            // Type-only cycle (a -> z -> a) is ignored; mixed runtime cycle (m1 -> m2 -> m1) is still caught.
            expect(runtimeOnly.cycles.map((c) => c.key)).toEqual([
              "src/m1.ts -> src/m2.ts -> src/m1.ts",
            ]);
          }),
      ),
  );

  test("CLI baseline ratchet supports --write-baseline, --baseline pass/fail, and --update-baseline via dist/module-boundaries-bin.js", async () => {
    const dir = await makeFixture({
      "package.json": JSON.stringify({ name: "ratchet-repo" }),
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
      "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
    });
    const baselinePath = path.join(dir, ".module-boundaries-baseline.json");
    const binPath = path.join(ROOT, "dist", "module-boundaries-bin.js");

    try {
      // 1. Fails without baseline.
      const initial = spawnSync(process.execPath, [binPath, "--strict", dir], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(initial.status).toBe(1);
      expect(initial.stderr).toContain("src/a.ts -> src/b.ts -> src/a.ts");

      // 2. Write baseline succeeds.
      const writeRes = spawnSync(
        process.execPath,
        [binPath, "--write-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(writeRes.status, writeRes.stdout + writeRes.stderr).toBe(0);

      // 3. Re-checking against baseline passes with 0 new issues.
      const passRes = spawnSync(
        process.execPath,
        [binPath, "--baseline", baselinePath, "--strict", dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(passRes.status, passRes.stdout + passRes.stderr).toBe(0);
      expect(passRes.stdout).toContain("0 new cycles");

      // 4. Adding a new cycle fails ratchet AND --update-baseline refuses to weaken ratchet.
      await fs.writeFile(
        path.join(dir, "src", "c.ts"),
        'import { d } from "./d.ts";\nexport const c = d;\n',
      );
      await fs.writeFile(
        path.join(dir, "src", "d.ts"),
        'import { c } from "./c.ts";\nexport const d = c;\n',
      );
      const regressRes = spawnSync(
        process.execPath,
        [binPath, "--baseline", baselinePath, "--strict", dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(regressRes.status).toBe(1);
      expect(regressRes.stderr).toContain("src/c.ts -> src/d.ts -> src/c.ts");

      const refuseWeaken = spawnSync(
        process.execPath,
        [binPath, "--update-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(refuseWeaken.status).toBe(1);

      // 5. Fixing all cycles lets --update-baseline tighten the baseline to empty.
      await fs.rm(path.join(dir, "src", "c.ts"));
      await fs.rm(path.join(dir, "src", "d.ts"));
      await fs.writeFile(
        path.join(dir, "src", "b.ts"),
        "export const b = 1;\n",
      );
      const tighten = spawnSync(
        process.execPath,
        [binPath, "--update-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(tighten.status, tighten.stdout + tighten.stderr).toBe(0);
      const updated = await fs.readFile(baselinePath, "utf8");
      expect(updated).toContain('"cycles": []');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.effect(
    "resolves conditional root exports without '.' wrapper and matches longest zone prefix",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({
            name: "cond-exports-root",
            private: true,
            workspaces: ["packages/*"],
          }),
          "packages/billing/package.json": JSON.stringify({
            name: "@acme/billing",
            exports: {
              bun: "./src/index.ts",
              default: "./dist/index.js",
            },
          }),
          "packages/billing/src/index.ts": "export const bill = 1;\n",
          "packages/app/package.json": JSON.stringify({
            name: "@acme/app",
          }),
          "packages/app/src/index.ts":
            'import { bill } from "@acme/billing";\nexport const total = bill;\n',
          "packages/app/src/nested/ui.ts":
            'import { bill } from "@acme/billing";\nexport const ui = bill;\n',
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, {
              config: {
                zones: {
                  app: "packages/app/src",
                  ui: "packages/app/src/nested",
                  billing: "packages/billing/src",
                },
                forbidden: [
                  { from: "ui", to: "billing", rule: "no-ui-to-billing" },
                ],
              },
            });
            const rules = report.violations.map(
              (v) => `${v.rule}:${v.from}:${v.specifier}`,
            );
            expect(rules).toContain(
              "no-cross-seam-leak:packages/app/src/index.ts:@acme/billing",
            );
            expect(rules).toContain(
              "no-ui-to-billing:packages/app/src/nested/ui.ts:@acme/billing",
            );
          }),
      ),
  );

  it.effect(
    "prunes dead-end SCC paths via Johnson's algorithm without hanging on 60-node layered barrel graphs",
    () => {
      const files: Record<string, string> = {
        "package.json": JSON.stringify({ name: "large-scc-repo" }),
        "src/a.ts":
          'import { idx } from "./index.ts";\nexport const a = idx;\n',
        "src/index.ts":
          'import { a } from "./a.ts";\nimport { m01 } from "./m01.ts";\nexport const idx = a + m01;\n',
      };
      const count = 60;
      for (let i = 1; i <= count; i += 1) {
        const cur = `m${String(i).padStart(2, "0")}`;
        const imports: Array<string> = [];
        if (i < count) {
          const n1 = `m${String(i + 1).padStart(2, "0")}`;
          imports.push(`import { ${n1} } from "./${n1}.ts";`);
        }
        if (i + 1 < count) {
          const n2 = `m${String(i + 2).padStart(2, "0")}`;
          imports.push(`import { ${n2} } from "./${n2}.ts";`);
        }
        if (i === count) {
          imports.push('import { idx } from "./index.ts";');
        }
        files[`src/${cur}.ts`] =
          `${imports.join("\n")}\nexport const ${cur} = ${String(i)};\n`;
      }
      return withFixture(files, (dir) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const report = yield* checkModuleBoundaries(dir, { strict: true });
          const elapsedMs = performance.now() - startedAt;
          expect(report.sccs.length).toBe(1);
          expect(report.cycles.length).toBeGreaterThan(0);
          expect(elapsedMs).toBeLessThan(2000);
        }),
      );
    },
  );

  test.each([
    ["--json"],
    ["boundaries", "--json"],
    ["module-boundaries", "--json"],
  ])(
    "built dist/bin.js %s runs one command and prints its JSON once",
    (...args) => {
      const binJs = path.join(ROOT, "dist", "bin.js");
      const ran = spawnSync(process.execPath, [binJs, ...args, ROOT], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(ran.status, ran.stderr).toBe(0);
      expect(ran.stderr).toBe("");
      const parsed: unknown = JSON.parse(ran.stdout);
      expect(typeof parsed).toBe("object");
    },
  );

  /** Two packages `a` and `b` whose files import each other by name, as `files` of (own name, other name). */
  const pair = (
    member: (name: string, other: string) => Readonly<Record<string, string>>,
    fields: Readonly<Record<string, unknown>>,
  ): Record<string, string> => ({
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    ...Object.fromEntries(
      [
        ["a", "b"],
        ["b", "a"],
      ].flatMap(([name = "", other = ""]) =>
        Object.entries({
          "package.json": JSON.stringify({
            name,
            ...fields,
            dependencies: { [other]: "workspace:*" },
          }),
          ...member(name, other),
        }).map(([rel, text]) => [`packages/${name}/${rel}`, text]),
      ),
    ),
  });
  const cycleOf = (file: string) =>
    `packages/a/${file} -> packages/b/${file} -> packages/a/${file}`;

  it.effect("fails when zones names what is missing or outside the root", () =>
    withFixture({ "src/ui/a.ts": "", "src/b.ts": "" }, (dir) =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => fs.realpath(dir));
        const check = (ui: string) =>
          checkModuleBoundaries(dir, {
            config: {
              zones: { ui, b: "src/b.ts" },
              forbidden: [{ from: "ui", to: "b", rule: "no-b" }],
            },
          });
        for (const wrong of ["scr/ui", "..", "src/../../gone"]) {
          const error = yield* Effect.flip(check(wrong));
          expect(error.message).toBe(
            `"zones" names what is missing or outside ${root}: "${wrong}"`,
          );
        }
        yield* writeFiles(dir, { "src/ui/a.ts": 'import "../b.ts";\n' });
        for (const right of ["src/ui", "./src/ui/", "src/../src/ui"]) {
          expect(keysOf(yield* check(right)).violations).toEqual([
            "[no-b] src/ui/a.ts -> src/b.ts (../b.ts)",
          ]);
        }
      }),
    ),
  );

  it.effect.each<[string, string, Record<string, string>]>([
    [
      "node and default",
      "node.ts",
      { node: "./src/node.ts", default: "./src/index.ts" },
    ],
    [
      "import and types",
      "js.js",
      { import: "./src/js.js", types: "./src/index.ts" },
    ],
  ])(
    "follows every source that an entry names under %s",
    ([, first, conditions]) =>
      withFixture(
        pair(
          (_, other) => ({
            "src/index.ts": `import "${other}";\n`,
            [`src/${first}`]: "",
          }),
          { exports: conditions },
        ),
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual({
              violations: [],
              cycles: [cycleOf("src/index.ts")],
            });
            yield* writeFiles(dir, {
              [`packages/a/src/${first}`]: 'import "b";\n',
              [`packages/b/src/${first}`]: 'import "a";\n',
            });
            const { cycles } = keysOf(yield* checkModuleBoundaries(dir));
            expect(cycles).toEqual([
              cycleOf("src/index.ts"),
              cycleOf(`src/${first}`),
            ]);
          }),
      ),
  );

  it.effect(
    "combines the conditions of different packages, but never two platforms",
    () => {
      const exportsOf = (...names: ReadonlyArray<string>) => ({
        exports: Object.fromEntries(
          names.map((name) => [name, `./src/${name}.ts`]),
        ),
      });
      const files = (
        a: ReadonlyArray<string>,
        b: ReadonlyArray<string>,
        from: string,
        to: string,
      ) => {
        const member = (
          name: string,
          other: string,
          names: ReadonlyArray<string>,
          importing: string,
        ) => ({
          [`packages/${name}/package.json`]: JSON.stringify({
            name,
            ...exportsOf(...names),
            dependencies: { [other]: "workspace:*" },
          }),
          ...Object.fromEntries(
            names.map((file) => [
              `packages/${name}/src/${file}.ts`,
              file === importing ? `import "${other}";\n` : "",
            ]),
          ),
        });
        return {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          ...member("a", "b", a, from),
          ...member("b", "a", b, to),
        };
      };
      const platforms = ["node", "browser"];
      return Effect.gen(function* () {
        const cyclesOf = (given: Record<string, string>, runtimeOnly = false) =>
          withFixture(given, (dir) =>
            Effect.map(
              checkModuleBoundaries(dir, { runtimeOnly }),
              (report) => keysOf(report).cycles,
            ),
          );
        // No runtime loads the file for Node and the one for a browser together.
        expect(
          yield* cyclesOf(files(platforms, platforms, "node", "browser")),
        ).toEqual([]);
        expect(
          yield* cyclesOf(files(platforms, platforms, "browser", "browser")),
        ).toEqual([cycleOf("src/browser.ts")]);
        const mixed = [
          "packages/a/src/browser.ts -> packages/b/src/require.ts -> packages/a/src/browser.ts",
        ];
        expect(
          yield* cyclesOf(
            files(platforms, ["import", "require"], "browser", "require"),
          ),
        ).toEqual(mixed);
        // Only TypeScript reads `types`, so such a file is in no cycle while the program runs.
        const typed = files(
          ["import", "types"],
          ["import", "types"],
          "types",
          "types",
        );
        expect(yield* cyclesOf(typed)).toEqual([cycleOf("src/types.ts")]);
        expect(yield* cyclesOf(typed, true)).toEqual([]);
      });
    },
  );

  it.effect(
    "follows a #name to the package and the file that it stands for, and no further",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/a/package.json": JSON.stringify({
            name: "a",
            imports: {
              "#b": { browser: "./src/b.ts", default: "b" },
              "#far": { node: "far-away", default: "./src/far.ts" },
            },
            exports: "./src/index.ts",
          }),
          "packages/a/src/index.ts": 'import "#b";\nimport "#far";\n',
          "packages/a/src/b.ts": "",
          "packages/a/src/far.ts": 'import "./index.ts";\n',
          "packages/b/package.json": JSON.stringify({
            name: "b",
            exports: "./src/index.ts",
            dependencies: { a: "workspace:*" },
          }),
          "packages/b/src/index.ts": 'import "a";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual({
              violations: [
                "[no-cross-seam-leak] packages/a/src/index.ts -> packages/b/src/index.ts (#b)",
              ],
              cycles: [
                "packages/a/src/far.ts -> packages/a/src/index.ts -> packages/a/src/far.ts",
                cycleOf("src/index.ts"),
              ],
            });
          }),
      ),
  );

  it.effect(
    "follows a script by hand that has the name of a TypeScript source for another platform",
    () =>
      withFixture(
        pair(
          (_, other) => ({
            "node/index.js": `import "${other}";\n`,
            "browser/index.ts": `import "${other}";\n`,
          }),
          {
            exports: { node: "./node/index.js", browser: "./browser/index.ts" },
          },
        ),
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              cycleOf("browser/index.ts"),
              cycleOf("node/index.js"),
            ]);
          }),
      ),
  );

  it.effect("applies a forbidden zone to every source of an entry", () =>
    withFixture(
      {
        "package.json": JSON.stringify({
          name: "core",
          exports: { node: "./src/node.ts", browser: "./src/web/index.ts" },
        }),
        "src/node.ts": "",
        "src/web/index.ts": "",
        "src/cli/a.ts": 'import "core";\n',
      },
      (dir) =>
        Effect.gen(function* () {
          const report = yield* checkModuleBoundaries(dir, {
            config: {
              zones: { web: "src/web", cli: "src/cli" },
              forbidden: [{ from: "cli", to: "web", rule: "no-web" }],
            },
          });
          expect(keysOf(report).violations).toEqual([
            "[no-web] src/cli/a.ts -> src/web/index.ts (core)",
          ]);
        }),
    ),
  );

  it.effect("compares the imports of a cut group under every condition", () => {
    // Under `node` all files import each other. In a browser, each one imports only `web.ts`.
    const byCondition = Object.entries(mesh(7)).map(
      ([file, text]): [string, string] => [
        file,
        text.replaceAll(/"\.\/(f\d)\.ts"/gu, '"#$1"'),
      ],
    );
    return ratchetMesh(
      {
        ...Object.fromEntries(byCondition),
        "package.json": JSON.stringify({
          name: "mesh",
          imports: { "#*": { node: "./src/*.ts", browser: "./src/web.ts" } },
        }),
        "src/web.ts": "",
      },
      // This closes a cycle with each file, and none of them is long enough to cut the list.
      { "src/web.ts": 'import "./f1.ts";\n' },
      ({ status, output }) =>
        Effect.sync(() => {
          expect(status, output).toBe(1);
          expect(output).toContain("src/web.ts -> src/f1.ts (this import");
        }),
    );
  });

  it.effect(
    "finds the same cycle before and after a build outside dist without an outDir",
    () =>
      withFixture(
        pair((_, other) => ({ "src/index.ts": `import "${other}";\n` }), {
          exports: {
            types: "./lib/index.d.ts",
            development: "./src/index.ts",
            default: "./lib/index.js",
          },
        }),
        (dir) =>
          Effect.gen(function* () {
            const expected = {
              violations: [],
              cycles: [cycleOf("src/index.ts")],
            };
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
            yield* Effect.promise(async () => {
              for (const name of ["a", "b"]) {
                const lib = path.join(dir, "packages", name, "lib");
                await fs.mkdir(lib);
                await fs.writeFile(path.join(lib, "index.js"), "");
                await fs.writeFile(path.join(lib, "index.d.ts"), "");
              }
            });
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
            // A script in `lib` may be written by hand, so its imports count as well.
            yield* writeFiles(dir, {
              "packages/a/lib/index.js": 'import "b";\n',
              "packages/b/lib/index.js": 'import "a";\n',
            });
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              cycleOf("lib/index.js"),
              cycleOf("src/index.ts"),
            ]);
          }),
      ),
  );

  /**
   * Packages `a` and `b` with these `exports`. Of their files, only `src/<from>` and `src/<to>`
   * import the other package.
   */
  const twoPackages = (
    exportsOf: readonly [unknown, unknown],
    [from, to]: readonly [string, string],
  ): Record<string, string> => {
    const member = (
      name: string,
      other: string,
      entry: unknown,
      importing: string,
    ) => ({
      [`packages/${name}/package.json`]: JSON.stringify({
        name,
        exports: { ".": entry },
        dependencies: { [other]: "workspace:*" },
      }),
      ...Object.fromEntries(
        [...JSON.stringify(entry).matchAll(/"\.\/src\/([^"]+)"/gu)].map(
          ([, file = ""]) => [
            `packages/${name}/src/${file}`,
            file === importing ? `import "${other}";\n` : "",
          ],
        ),
      ),
    });
    return {
      "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
      ...member("a", "b", exportsOf[0], from),
      ...member("b", "a", exportsOf[1], to),
    };
  };
  /** An entry that leads each of these conditions to the file of the same name. */
  const byName = (...names: ReadonlyArray<string>) =>
    Object.fromEntries(names.map((name) => [name, `./src/${name}.ts`]));
  const defaultFirst = byName("default", "node", "browser");

  it.effect.each<
    [
      string,
      { readonly all: boolean; readonly running: boolean },
      readonly [unknown, unknown],
      readonly [string, string],
    ]
  >([
    [
      "a platform that the other entry lacks",
      { all: false, running: false },
      [byName("node", "deno"), byName("node", "browser")],
      ["node.ts", "browser.ts"],
    ],
    [
      "node, where the other entry has the browser first",
      { all: false, running: false },
      [byName("node", "deno"), byName("browser", "node")],
      ["node.ts", "browser.ts"],
    ],
    [
      "a script that isn't the likeliest file",
      { all: true, running: true },
      [
        { node: "./src/node.ts", browser: "./src/web.js" },
        { node: "./src/node.ts", browser: "./src/web.js" },
      ],
      ["web.js", "web.js"],
    ],
    [
      "default where the browser's file is missing",
      { all: false, running: false },
      [
        { browser: "./gone.ts", default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["default.ts", "browser.ts"],
    ],
    [
      "default where the browser's target is invalid",
      { all: false, running: false },
      [
        { browser: "gone.ts", default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["default.ts", "browser.ts"],
    ],
    ...["./gone.d.ts", "gone.ts", []].map(
      (
        skipped,
      ): [
        string,
        { all: boolean; running: boolean },
        [unknown, unknown],
        [string, string],
      ] => [
        `default where TypeScript skips ${JSON.stringify(skipped)}`,
        { all: true, running: false },
        [
          { ...byName("node"), types: skipped, default: "./src/default.ts" },
          byName("types", "default"),
        ],
        ["default.ts", "types.ts"],
      ],
    ),
    [
      "default where the browser's array is empty",
      { all: false, running: false },
      [
        { browser: [], default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["default.ts", "browser.ts"],
    ],
    [
      "default in a build to CommonJS, where only import has an empty array",
      { all: true, running: true },
      [
        { ...byName("node"), import: [], default: "./src/default.ts" },
        { ...byName("node"), import: [], default: "./src/default.ts" },
      ],
      ["default.ts", "default.ts"],
    ],
    [
      "a condition inside an array of one",
      { all: true, running: true },
      [
        { default: [byName("node", "browser")] },
        { default: [byName("node", "browser")] },
      ],
      ["browser.ts", "browser.ts"],
    ],
    [
      "an array where null stops TypeScript",
      { all: false, running: false },
      [
        { node: "./src/node.ts", types: [null, "./src/second.ts"] },
        byName("types", "default"),
      ],
      ["second.ts", "types.ts"],
    ],
    [
      "default and types, which only TypeScript reads",
      { all: true, running: false },
      [byName("node", "default"), byName("types", "import", "require")],
      ["default.ts", "types.ts"],
    ],
    [
      "one unknown name and a platform",
      { all: false, running: false },
      [byName("node", "web"), byName("web", "node")],
      ["node.ts", "web.ts"],
    ],
    [
      "the same unknown name",
      { all: true, running: true },
      [byName("node", "web"), byName("web", "node")],
      ["web.ts", "web.ts"],
    ],
    [
      "react-server and a platform",
      { all: true, running: true },
      [byName("node", "default"), byName("react-server", "default")],
      ["node.ts", "react-server.ts"],
    ],
    [
      "development and production",
      { all: false, running: false },
      [byName("production", "default"), byName("development", "default")],
      ["production.ts", "development.ts"],
    ],
    [
      "node after default",
      { all: false, running: false },
      [defaultFirst, defaultFirst],
      ["node.ts", "node.ts"],
    ],
    [
      "node after default inside a condition",
      { all: false, running: false },
      [{ import: defaultFirst }, { import: defaultFirst }],
      ["node.ts", "node.ts"],
    ],
    [
      "default before node",
      { all: true, running: true },
      [defaultFirst, defaultFirst],
      ["default.ts", "default.ts"],
    ],
    [
      "default where null stops the browser",
      { all: false, running: false },
      [
        { browser: null, default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["default.ts", "browser.ts"],
    ],
    [
      "default where a condition inside browser doesn't hold",
      { all: true, running: true },
      [
        { browser: byName("deno"), default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["default.ts", "browser.ts"],
    ],
    [
      "the target after null in an array",
      { all: true, running: true },
      [
        { browser: [null, "./src/second.ts"], default: "./src/default.ts" },
        byName("browser", "default"),
      ],
      ["second.ts", "browser.ts"],
    ],
    [
      "the target after the first in an array",
      { all: false, running: false },
      [
        {
          browser: ["./src/first.ts", "./src/second.ts"],
          default: "./src/default.ts",
        },
        byName("browser", "default"),
      ],
      ["second.ts", "browser.ts"],
    ],
    [
      "types for another version of TypeScript",
      { all: false, running: false },
      [
        { default: byName("types@<5", "types", "default") },
        { default: byName("types@<5", "types", "default") },
      ],
      ["types@<5.ts", "types@<5.ts"],
    ],
  ])(
    "judges a cycle through %s as the real tools do",
    ([, expected, exportsOf, importing]) =>
      withFixture(twoPackages(exportsOf, importing), (dir) =>
        Effect.gen(function* () {
          const [from, to] = importing;
          const cycle = `packages/a/src/${from} -> packages/b/src/${to} -> packages/a/src/${from}`;
          const cyclesOf = (runtimeOnly: boolean) =>
            Effect.map(
              checkModuleBoundaries(dir, { runtimeOnly }),
              (report) => keysOf(report).cycles,
            );
          expect(yield* cyclesOf(false)).toEqual(expected.all ? [cycle] : []);
          expect(yield* cyclesOf(true)).toEqual(
            expected.running ? [cycle] : [],
          );
        }),
      ),
  );

  it.effect(
    "doesn't mix platforms where a #name stands for a package from outside",
    () =>
      withFixture(
        {
          ...twoPackages(
            [byName("node", "default"), "./src/index.ts"],
            ["node.ts", "index.ts"],
          ),
          "packages/a/package.json": JSON.stringify({
            name: "a",
            imports: { "#b": { node: "far-away", browser: "b" } },
            exports: byName("node", "default"),
            dependencies: { b: "workspace:*" },
          }),
          "packages/a/src/node.ts": 'import "#b";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual(
              [],
            );
          }),
      ),
  );

  it.effect.each(["./dist/types.d.ts", "./src/types.js"])(
    "follows types to the source that TypeScript reads for %s",
    (types) =>
      withFixture(
        pair(
          (_, other) => ({
            "src/node.ts": "",
            "src/types.ts": `import "${other}";\n`,
            "tsconfig.json": JSON.stringify({
              compilerOptions: { outDir: "dist", rootDir: "src" },
            }),
          }),
          { exports: { node: "./src/node.ts", types } },
        ),
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              cycleOf("src/types.ts"),
            ]);
          }),
      ),
  );

  it.effect("knows the conditions of a package behind a #name", () =>
    withFixture(
      {
        ...twoPackages(
          ["./src/index.ts", byName("node", "browser")],
          ["index.ts", "browser.ts"],
        ),
        "packages/a/package.json": JSON.stringify({
          name: "a",
          imports: { "#b": { default: "b" } },
          exports: "./src/index.ts",
          dependencies: { b: "workspace:*" },
        }),
        "packages/a/src/index.ts": 'import "#b";\n',
      },
      (dir) =>
        Effect.gen(function* () {
          expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
            "packages/a/src/index.ts -> packages/b/src/browser.ts -> packages/a/src/index.ts",
          ]);
        }),
    ),
  );

  it.effect(
    "follows a script by hand that has a declaration file beside it",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({
            name: "core",
            exports: {
              node: "./src/node/index.js",
              browser: "./src/web/index.ts",
            },
          }),
          "src/node/index.js": 'import "./other.js";\n',
          "src/node/index.d.ts": "",
          "src/node/other.js": 'import "core";\n',
          "src/web/index.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              "src/node/index.js -> src/node/other.js -> src/node/index.js",
            ]);
          }),
      ),
  );

  it.effect(
    "follows a main that names a folder both to its script and to the source",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/a/package.json": JSON.stringify({ name: "a", main: "lib" }),
          "packages/a/tsconfig.json": JSON.stringify({
            compilerOptions: { outDir: "lib", rootDir: "src" },
          }),
          "packages/a/lib/index.js": 'import "./own.js";\n',
          "packages/a/lib/own.js": 'import "a";\n',
          "packages/a/src/index.ts": 'import "./own.ts";\n',
          "packages/a/src/own.ts": 'import "a";\n',
        },
        (dir) =>
          Effect.gen(function* () {
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              "packages/a/lib/index.js -> packages/a/lib/own.js -> packages/a/lib/index.js",
              "packages/a/src/index.ts -> packages/a/src/own.ts -> packages/a/src/index.ts",
            ]);
          }),
      ),
  );

  /** Lets `node:fs/promises` answer as a disk does that ignores letter case, while `use` runs. */
  const withPatchedFs = <A, E>(
    patch: Partial<Pick<typeof fsDefault, "readdir" | "realpath">>,
    use: Effect.Effect<A, E>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const { readdir, realpath } = fsDefault;
        Object.assign(fsDefault, patch);
        syncBuiltinESMExports();
        return { readdir, realpath };
      }),
      () => use,
      (original) =>
        Effect.sync(() => {
          Object.assign(fsDefault, original);
          syncBuiltinESMExports();
        }),
    );

  it.effect("reads a config that the disk lists in other letter case", () =>
    withFixture(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@b": ["./src/b.ts"] } },
        }),
        "src/a.ts": 'import "@b";\n',
        "src/b.ts": 'import "./a.ts";\n',
      },
      (dir) => {
        // On such a disk, `tsconfig.json` opens the file that the folder lists as `TSConfig.json`.
        const readdir = new Proxy(fsDefault.readdir, {
          apply: async (target, self, args) => {
            const listed: unknown = await Reflect.apply(target, self, args);
            return (Array.isArray(listed) ? listed : []).map(
              (entry: unknown) => {
                if (typeof entry === "string") {
                  return entry.replace("tsconfig", "TSConfig");
                }
                if (entry instanceof Dirent) {
                  const name = String(entry.name);
                  entry.name = name.replace("tsconfig", "TSConfig");
                }
                return entry;
              },
            );
          },
        });
        return withPatchedFs(
          { readdir },
          Effect.gen(function* () {
            expect(yield* Effect.promise(() => fs.readdir(dir))).toContain(
              "TSConfig.json",
            );
            expect(keysOf(yield* checkModuleBoundaries(dir)).cycles).toEqual([
              "src/a.ts -> src/b.ts -> src/a.ts",
            ]);
          }),
        );
      },
    ),
  );

  it.effect(
    "applies a zone that the disk has in other letter case, and refuses a link out of the root",
    () =>
      withFixture(
        {
          "repo/src/ui/a.ts": 'import "../b.ts";\n',
          "repo/src/b.ts": "",
          "outside/c.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            const root = path.join(dir, "repo");
            const check = (ui: string) =>
              checkModuleBoundaries(root, {
                config: {
                  zones: { ui, b: "src/b.ts" },
                  forbidden: [{ from: "ui", to: "b", rule: "no-b" }],
                },
              });
            const realpath = new Proxy(fsDefault.realpath, {
              apply: (target, self, args) =>
                Reflect.apply(target, self, [
                  String(args[0]).replace(/UI$/u, "ui"),
                ]),
            });
            const report = yield* withPatchedFs({ realpath }, check("src/UI"));
            expect(keysOf(report).violations).toEqual([
              "[no-b] src/ui/a.ts -> src/b.ts (../b.ts)",
            ]);
            yield* Effect.promise(() =>
              fs.symlink(path.join(dir, "outside"), path.join(root, "src/out")),
            );
            const error = yield* Effect.flip(check("src/out"));
            expect(error.message).toContain('"zones" names what is missing');
          }),
      ),
  );

  it.effect(
    "warns about a broken tsconfig.json of a checked package whose files have a nearer one",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/a/package.json": JSON.stringify({ name: "a" }),
          "packages/a/tsconfig.json": "{ nope",
          "packages/a/src/tsconfig.json": "{}",
          "packages/a/src/index.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            expect((yield* checkModuleBoundaries(dir)).warnings).toEqual([
              expect.stringMatching(
                /^packages\/a\/tsconfig\.json can't be read/u,
              ),
            ]);
          }),
      ),
  );

  it.effect(
    "reports one message of each rule for a name, and checks each file that it reaches",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/a/package.json": JSON.stringify({
            name: "a",
            imports: {
              "#deep": { node: "b", browser: "b/internal.ts" },
              "#never": { default: "b", browser: "b/internal.ts" },
              "#ui": { node: "./ui/node.ts", default: "./ui/other.ts" },
            },
            dependencies: { b: "workspace:*" },
          }),
          "packages/a/index.ts":
            'import "#deep";\nimport "#never";\nimport "#ui";\n',
          "packages/a/ui/node.ts": "",
          "packages/a/ui/other.ts": "",
          "packages/b/package.json": JSON.stringify({
            name: "b",
            exports: { ".": "./index.ts" },
          }),
          "packages/b/index.ts": "",
          "packages/b/internal.ts": "",
        },
        (dir) =>
          Effect.gen(function* () {
            const report = yield* checkModuleBoundaries(dir, {
              config: {
                zones: { ui: "packages/a/ui" },
                forbidden: [{ from: "a", to: "ui", rule: "no-ui" }],
              },
            });
            expect(keysOf(report).violations).toEqual([
              "[no-deep-internal-import] packages/a/index.ts -> packages/b/internal.ts (#deep)",
              "[no-ui] packages/a/index.ts -> packages/a/ui/node.ts (#ui)",
            ]);
          }),
      ),
  );

  it.effect(
    "fails on a new import where the cycles of two conditions fill the baseline",
    () => {
      // 128 cycles for each condition, so that no search is cut, but the baseline holds 256.
      const rungs = Array.from({ length: 7 }, (_, i) => i);
      const both = (i: number) =>
        `import "./l${String(i)}a.ts";\nimport "./l${String(i)}b.ts";\n`;
      const ladder = {
        "package.json": JSON.stringify({
          name: "ladder",
          imports: {
            "#platform": { node: "./src/node.ts", default: "./src/other.ts" },
          },
        }),
        "src/a.ts": 'import "#platform";\n',
        "src/node.ts": both(0),
        "src/other.ts": both(0),
        ...Object.fromEntries(
          rungs.flatMap((i) =>
            ["a", "b"].map((side) => [
              `src/l${String(i)}${side}.ts`,
              i === rungs.length - 1 ? 'import "./a.ts";\n' : both(i + 1),
            ]),
          ),
        ),
      };
      return ratchetMesh(
        ladder,
        { "src/l0a.ts": `${both(1)}import "./a.ts";\n` },
        Effect.fnUntraced(function* ({ status, output }, dir, baseline) {
          expect(status, output).toBe(1);
          expect(output).toContain(
            "FAIL [no-circular-dependency] src/a.ts -> src/node.ts -> src/l0a.ts -> src/a.ts",
          );
          expect(output).toContain(
            "FAIL [no-circular-dependency] src/a.ts -> src/other.ts -> src/l0a.ts -> src/a.ts",
          );
          expect(output).not.toContain("may be new");
          expect(decodeBaseline(yield* readBaseline(dir)).imports).toEqual([]);
          yield* writeFiles(dir, { "src/l0a.ts": both(1) });
          const unchanged = yield* runCli("--baseline", baseline, dir);
          expect(unchanged.status, unchanged.output).toBe(0);
        }),
      );
    },
  );

  it.effect(
    "fails when an import of a cut group that only a browser had now always holds",
    () =>
      ratchetMesh(
        {
          ...mesh(7),
          "package.json": JSON.stringify({
            name: "mesh",
            imports: {
              "#p": { browser: "./src/d.ts", default: "./src/n.ts" },
              "#q": { browser: "./src/k.ts", default: "./src/m.ts" },
            },
          }),
          "src/a.ts": 'import "#p";\n',
          "src/n.ts": 'import "./f1.ts";\nimport "./m.ts";\n',
          "src/m.ts": 'import "./a.ts";\nimport "./d.ts";\n',
          "src/d.ts": 'import "#q";\n',
          "src/k.ts": 'import "./a.ts";\n',
          "src/f1.ts": `${mesh(7)["src/f1.ts"] ?? ""}import "./a.ts";\n`,
        },
        // Each import of the new cycle `a -> d -> m -> a` lay on another cycle before.
        { "src/a.ts": 'import "#p";\nimport "./d.ts";\n' },
        ({ status, output }, dir) =>
          Effect.gen(function* () {
            expect(status, output).toBe(1);
            expect(output).toContain("src/a.ts -> src/d.ts (this import");
            expect(decodeBaseline(yield* readBaseline(dir)).imports).toContain(
              "src/a.ts -> src/d.ts (conditional)",
            );
          }),
      ),
  );

  it.effect(
    "fails when an import that only a browser had cuts a list that the baseline holds whole",
    () => {
      const both = (i: number) =>
        `import "./l${String(i)}a.ts";\nimport "./l${String(i)}b.ts";\n`;
      return ratchetMesh(
        {
          "package.json": JSON.stringify({
            name: "ladder",
            imports: {
              "#p": { browser: "./src/x.ts", default: "./src/n.ts" },
              "#q": { browser: "./src/k.ts", default: "./src/y.ts" },
            },
          }),
          "src/a.ts": 'import "#p";\n',
          "src/k.ts": 'import "./a.ts";\n',
          "src/n.ts": `${both(0)}import "./y.ts";\n`,
          "src/x.ts": 'import "#q";\n',
          "src/y.ts": 'import "./l0a.ts";\nimport "./x.ts";\n',
          ...Object.fromEntries(
            [0, 1, 2, 3, 4, 5, 6].flatMap((i) =>
              ["a", "b"].map((side) => [
                `src/l${String(i)}${side}.ts`,
                i === 6 ? 'import "./a.ts";\n' : both(i + 1),
              ]),
            ),
          ),
        },
        // 192 cycles start at `a.ts` under `default`, and this import adds 64.
        { "src/a.ts": 'import "#p";\nimport "./x.ts";\n' },
        ({ status, output }, dir) =>
          Effect.gen(function* () {
            expect(status, output).toBe(1);
            expect(output).toContain("src/a.ts -> src/x.ts -> src/y.ts");
            const baseline = decodeBaseline(yield* readBaseline(dir));
            expect(baseline.imports).toBeUndefined();
          }),
      );
    },
  );

  it("knows the version of TypeScript that the package brings along", () => {
    expect(packageJson.dependencies.typescript).toMatch(
      new RegExp(`^${TYPESCRIPT_VERSION.join("\\.")}\\.`, "u"),
    );
    const [major] = TYPESCRIPT_VERSION;
    const next = String(major + 1);
    for (const range of [
      `>=${String(major)}`,
      `^${String(major)}`,
      `${String(major)}.x`,
      "*",
      `>=5 <${next}`,
      `<5 || >=${String(major)}.0`,
      `<=${String(major)}`,
    ]) {
      expect(isTypesVersion(range), range).toBe(true);
    }
    for (const range of [
      "<5",
      "^5",
      `>${String(major)}`,
      `>=${next}`,
      `<${String(major)}.0`,
      `<5 || ${next}`,
      "latest",
    ]) {
      expect(isTypesVersion(range), range).toBe(false);
    }
  });

  it.effect.each<[string, Record<string, string>]>([
    ["rootDir", { outDir: "dist", rootDir: "src" }],
    ["no rootDir", { outDir: "dist" }],
  ])(
    "follows a main that names only the output folder to the source, with %s",
    ([, compilerOptions]) =>
      withFixture(
        pair(
          (_, other) => ({
            "src/index.ts": `import "${other}";\n`,
            "tsconfig.json": JSON.stringify({ compilerOptions }),
          }),
          { main: "dist" },
        ),
        (dir) =>
          Effect.gen(function* () {
            const expected = {
              violations: [],
              cycles: [cycleOf("src/index.ts")],
            };
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
            yield* Effect.promise(async () => {
              for (const name of ["a", "b"]) {
                const dist = path.join(dir, "packages", name, "dist");
                await fs.mkdir(dist);
                await fs.writeFile(path.join(dist, "index.js"), "");
              }
            });
            expect(keysOf(yield* checkModuleBoundaries(dir))).toEqual(expected);
          }),
      ),
  );

  it.effect(
    "warns about a broken package.json, a dangling tsconfig.json and an outDir under references, and still passes",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "packages/broken/package.json": "{ nope",
          "packages/list/package.json": "[]",
          "packages/dangling/package.json": JSON.stringify({
            name: "dangling",
          }),
          "packages/dangling/a.ts": "",
          "packages/referring/package.json": JSON.stringify({
            name: "referring",
          }),
          "packages/referring/a.ts": "",
          "packages/referring/tsconfig.json": JSON.stringify({
            files: [],
            references: [
              { path: "./tsconfig.build.json" },
              { path: "./tsconfig.test.json" },
              { path: "./inner" },
              { path: "./gone.json" },
            ],
          }),
          "packages/referring/tsconfig.build.json": JSON.stringify({
            extends: "./tsconfig.out.json",
          }),
          "packages/referring/tsconfig.out.json": JSON.stringify({
            compilerOptions: { outDir: "lib" },
          }),
          "packages/referring/tsconfig.test.json": "{}",
          // The files there read this config themselves.
          "packages/referring/inner/tsconfig.json": JSON.stringify({
            compilerOptions: { outDir: "lib" },
          }),
        },
        (dir) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              fs.symlink(
                path.join(dir, "gone.json"),
                path.join(dir, "packages", "dangling", "tsconfig.json"),
              ),
            );
            const report = yield* checkModuleBoundaries(dir);
            expect(report.exitCode).toBe(0);
            expect(report.warnings).toEqual([
              expect.stringMatching(
                /^packages\/broken\/package\.json can't be read \(.+\)\. Its package, and every name or workspace that it declares, went unchecked\.$/u,
              ),
              "packages/list/package.json can't be read (it holds no object). Its package, and every name or workspace that it declares, went unchecked.",
              expect.stringMatching(
                /^packages\/dangling\/tsconfig\.json can't be read \(.*ENOENT.*\)\. Any import through "paths" or "outDir" from there went unchecked\.$/u,
              ),
              'packages/referring/tsconfig.json names "./tsconfig.build.json" under "references", and only there an "outDir" is set. Any import that leads only into that folder went unchecked.',
            ]);
          }),
      ),
  );

  it.effect("warns about a folder that it can't read, and still passes", () =>
    withFixture(
      {
        "package.json": JSON.stringify({
          workspaces: ["packages/*", "apps/*", "none/*"],
        }),
        "packages/open/package.json": JSON.stringify({ name: "open" }),
        "packages/open/a.ts": "",
        "packages/open/shut/b.ts": "",
        "packages/shut/package.json": JSON.stringify({ name: "shut" }),
        "packages/no-package/a.ts": "",
        "apps/web/package.json": JSON.stringify({ name: "web" }),
      },
      (dir) => {
        const shut = ["apps", "packages/open/shut", "packages/shut"];
        const setMode = (mode: number) =>
          Effect.promise(async () => {
            for (const rel of shut) await fs.chmod(path.join(dir, rel), mode);
          });
        // Root can read every folder, so the check runs as another user then.
        const isRoot = process.getuid?.() === 0;
        return Effect.acquireUseRelease(
          Effect.andThen(
            Effect.promise(() => fs.chmod(dir, 0o755)),
            Effect.andThen(
              setMode(0),
              Effect.sync(() => {
                if (isRoot) process.seteuid?.(65_534);
              }),
            ),
          ),
          () =>
            Effect.gen(function* () {
              const report = yield* checkModuleBoundaries(dir);
              expect(report.exitCode).toBe(0);
              const [first, ...others] = [...report.warnings].sort();
              expect(first).toBe(
                "apps can't be read, so what lies there went unchecked.",
              );
              expect(
                others.map((warning) => warning.split(" can't be read")[0]),
              ).toEqual([
                "packages/open/shut",
                // `access` still answers for root, so that the package is found there first.
                `packages/shut${isRoot ? "/package.json" : ""}`,
              ]);
            }),
          () =>
            Effect.andThen(
              Effect.sync(() => {
                if (isRoot) process.seteuid?.(0);
              }),
              setMode(0o755),
            ),
        );
      },
    ),
  );

  it.effect(
    "warns about the tsconfig.json of a submodule's package only when a checked file imports it",
    () =>
      withFixture(
        {
          "package.json": JSON.stringify({
            workspaces: ["packages/*", "vendor/*"],
          }),
          "packages/app/package.json": JSON.stringify({
            name: "app",
            dependencies: { mono: "workspace:*" },
          }),
          "packages/app/a.ts": "",
          "vendor/mono/.git": "gitdir: /elsewhere\n",
          "vendor/mono/package.json": JSON.stringify({
            name: "mono",
            exports: "./lib/index.js",
          }),
          "vendor/mono/tsconfig.json": "{ nope",
        },
        (dir) =>
          Effect.gen(function* () {
            expect((yield* checkModuleBoundaries(dir)).warnings).toEqual([]);
            yield* writeFiles(dir, { "packages/app/a.ts": 'import "mono";\n' });
            const expected = [
              expect.stringMatching(
                /^vendor\/mono\/tsconfig\.json can't be read/u,
              ),
            ];
            expect((yield* checkModuleBoundaries(dir)).warnings).toEqual(
              expected,
            );
            // Without any entry, the name leads nowhere, perhaps because of that config.
            yield* writeFiles(dir, {
              "vendor/mono/package.json": JSON.stringify({ name: "mono" }),
            });
            expect((yield* checkModuleBoundaries(dir)).warnings).toEqual(
              expected,
            );
          }),
      ),
  );
});
