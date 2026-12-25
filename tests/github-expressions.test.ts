import { describe, expect, test } from "vite-plus/test";
import {
  canRun,
  evaluate,
  evaluateExpression,
  fillTexts,
  known,
  matrixRows,
  UNKNOWN,
  Value,
} from "../src/github-expressions.ts";
import type { Scope } from "../src/github-expressions.ts";

const scope: Scope = {
  inputs: new Map([
    ["name", [known("Box")]],
    ["either", [known("a"), known("b")]],
    ["any", [UNKNOWN]],
  ]),
  matrix: new Map([
    ["os", [known(["ubuntu", { Labels: ["x"] }])]],
    ["open", [known(["a", UNKNOWN])]],
  ]),
};
const RUNNER = Value.Variable({ name: "CI_RUNNER" });

describe("evaluateExpression", () => {
  test.each<[source: string, values: ReadonlyArray<unknown>]>([
    ["'it''s'", ["it's"]],
    ["0x1F", [31]],
    ["inputs.NAME == 'box'", [true]],
    ["inputs['name'] != 'box'", [false]],
    ["inputs.absent", [null]],
    ["1 == '1'", [true]],
    ["true == 1 && null == ''", [true]],
    ["'a' == 1", [false]],
    ["inputs.either == 'a'", [true, false]],
    ["!inputs.absent", [true]],
    ["false || 'x'", ["x"]],
    ["'x' || 'y'", ["x"]],
    ["'' && 'y'", [""]],
    ["matrix.os[0]", ["ubuntu"]],
    ["matrix.os[1].labels[0]", ["x"]],
    ["(matrix.os)[0]", ["ubuntu"]],
    ["fromJSON('{\"a\":[1]}').a[0]", [1]],
    ["format('{0}-{1}-{2}', 'a', 1, inputs.either)", ["a-1-?"]],
    ["format('{0}', github.job)", ["?"]],
    ["contains(matrix.os, 'UBUNTU')", [true]],
    ["contains(matrix.os, 'ubu')", [false]],
    ["contains(matrix.open, 'a')", [true]],
    ["contains(inputs.name, 'OX')", [true]],
    ["startsWith(inputs.name, 'b')", [true]],
    ["startsWith(inputs.name, 'x')", [false]],
    ["endsWith(inputs.name, 'X')", [true]],
    ["endsWith(matrix.os, 'x')", [false]],
    ["startsWith(inputs.either, 'a')", [true, false]],
  ])("works out %s", (source, values) => {
    expect(evaluateExpression(source, scope)).toEqual(values.map(known));
  });

  test.each([
    "github.ref",
    "inputs.any",
    "github.ref == 'x'",
    "!github.ref",
    "1 < 2",
    "contains(matrix.open, 'b')",
    "contains(github.ref, 'a')",
    "format(github.ref, 'a')",
    "fromJSON('{')",
    "fromJSON(github.ref)",
    "hashFiles('a')",
    "matrix.os[github.job]",
    "matrix.os[inputs.either]",
    "matrix.os.*",
    "('a'",
    "'a' 'b'",
    "'a' ||",
    "contains('a', 'a'",
    "#",
  ])("leaves %s open", (source) => {
    expect(evaluateExpression(source, scope)).toEqual([UNKNOWN]);
  });

  test("keeps the name of a variable", () => {
    expect(
      evaluateExpression("vars.ci_runner || 'ubuntu-latest'", scope),
    ).toEqual([RUNNER, known("ubuntu-latest")]);
  });
});

test("evaluate fills in a text around expressions", () => {
  const text = "a-${{ inputs.name }}-${{ inputs.either }}";
  expect(evaluate(text, scope)).toEqual([known("a-Box-a"), known("a-Box-b")]);
  expect(evaluate("a-${{ github.ref }}", scope)).toEqual([UNKNOWN]);
  expect(evaluate("${{ vars.CI_RUNNER }}", scope)).toEqual([RUNNER]);
  expect(fillTexts("a ${{ github.ref }} b", scope)).toEqual(["a ? b"]);
});

test("fillTexts keeps to 64 texts", () => {
  const texts = fillTexts("${{ inputs.either }}".repeat(8), scope);
  expect(texts).toHaveLength(64);
  expect(texts[0]).toBe("aaaaaa??");
});

test.each<[condition: unknown, answer: boolean]>([
  [undefined, true],
  [false, false],
  ["false", false],
  ["${{ false }}", false],
  ["${{ false }} && x", true],
  ["github.ref == 'x'", true],
  ["inputs.either == 'b'", true],
  ["inputs.either == 'c'", false],
])("canRun answers for %p", (condition, answer) => {
  expect(canRun(condition, scope)).toBe(answer);
});

describe("matrixRows", () => {
  const rows = (matrix: unknown) =>
    matrixRows({ matrix }, scope).map(
      (row) => row && Object.fromEntries(row.entries()),
    );
  const a = [known("a")];
  const b = [known("b")];

  test("leaves out what `exclude` names", () => {
    expect(
      rows({ x: ["a", "b"], Y: ["a", "b"], exclude: [{ x: "a", y: "b" }] }),
    ).toEqual([
      { x: a, y: a },
      { x: b, y: a },
      { x: b, y: b },
    ]);
  });

  test("adds an entry of `include` to the jobs that it fits, or as one more", () => {
    expect(
      rows({
        x: ["a", "b"],
        include: [{ z: "a" }, { x: "b", w: "b" }, { x: "c" }, { x: "c" }],
      }),
    ).toEqual([
      { x: a, z: a },
      { x: b, z: a, w: b },
      { x: [known("c")] },
      { x: [known("c")] },
    ]);
  });

  test("works out expressions inside an entry", () => {
    expect(
      rows({ x: [{ y: ["${{ inputs.either }}", "${{ github.ref }}"] }] }),
    ).toEqual([
      { x: [known({ y: ["a", UNKNOWN] }), known({ y: ["b", UNKNOWN] })] },
    ]);
    const loop: Record<string, unknown> = {};
    loop["y"] = loop;
    expect(rows({ x: [loop] })).toEqual([{ x: [known({ y: UNKNOWN })] }]);
  });

  test("leaves open what only a run knows", () => {
    expect(rows("${{ fromJSON(needs.a.outputs.b) }}")).toEqual([undefined]);
    expect(rows({ include: "${{ github.ref }}" })).toEqual([undefined]);
    expect(rows({ x: "${{ github.ref }}" })).toEqual([{ x: [UNKNOWN] }]);
    expect(matrixRows(undefined, scope)).toEqual([new Map()]);
  });

  test("keeps to 256 jobs", () => {
    const list = Array.from({ length: 20 }, (_, index) => index);
    expect(rows({ x: list, y: list })).toHaveLength(20);
  });
});
