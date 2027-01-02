import * as fs from "node:fs";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import { Schema } from "effect";

const Step = Schema.Struct({
  name: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  "working-directory": Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  "continue-on-error": Schema.optional(Schema.Unknown),
  "timeout-minutes": Schema.optional(Schema.Unknown),
});
const Job = Schema.Struct({
  "runs-on": Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  "continue-on-error": Schema.optional(Schema.Unknown),
  needs: Schema.optional(Schema.Unknown),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  concurrency: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  outputs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  "timeout-minutes": Schema.optional(Schema.Unknown),
  steps: Schema.optional(Schema.Array(Step)),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- the tests look at a few keys of a workflow
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    on: Schema.Struct({
      workflow_call: Schema.optional(
        Schema.Struct({
          inputs: Schema.optional(
            Schema.Record(
              Schema.String,
              Schema.Struct({ default: Schema.optional(Schema.Unknown) }),
            ),
          ),
          outputs: Schema.optional(
            Schema.Record(
              Schema.String,
              Schema.Struct({ value: Schema.String }),
            ),
          ),
        }),
      ),
    }),
    concurrency: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    permissions: Schema.Record(Schema.String, Schema.String),
    jobs: Schema.Record(Schema.String, Job),
  }),
  { onExcessProperty: "ignore" },
);

/** Each answer once, because a new VM context is slow and the simulation in main-status.test.ts asks thousands of times. */
const answers = new Map<string, string>();

/**
 * Evaluates a GitHub expression as JavaScript. GitHub ignores case when
 * comparing strings, so test ref spelling in the job scripts themselves.
 */
export function evaluate(
  expression: string,
  context: object,
  cancelled = false,
): string {
  const key = JSON.stringify([expression, context, cancelled]);
  const known = answers.get(key);
  if (known !== undefined) return known;
  const source = expression
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replaceAll(/\.([a-z]+(?:-[a-z]+)+)/gu, '["$1"]');
  const functions = {
    always: () => true,
    cancelled: () => cancelled,
    format: (text: string, ...values: ReadonlyArray<string>) =>
      text.replaceAll(/\{(\d)\}/gu, (_, index) => values[Number(index)] ?? ""),
    startsWith: (text: string, start: string) => text.startsWith(start),
    toJSON: (value: unknown) => JSON.stringify(value),
  };
  const answer = String(runInNewContext(source, { ...functions, ...context }));
  answers.set(key, answer);
  return answer;
}

export const WORKFLOWS = path.resolve(
  import.meta.dirname,
  "../.github/workflows",
);

export function readWorkflow(name: string) {
  const text = fs.readFileSync(path.join(WORKFLOWS, name), "utf8");
  return decode(Bun.YAML.parse(text));
}

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the tests look at a few keys of an action
const decodeAction = Schema.decodeUnknownSync(
  Schema.Struct({
    inputs: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    runs: Schema.Struct({ steps: Schema.Array(Step) }),
  }),
  { onExcessProperty: "ignore" },
);

/** The inputs and the one step of an action of this repository. */
export function readAction(name: string) {
  const file = path.resolve(WORKFLOWS, "../actions", name, "action.yml");
  const { inputs = {}, runs } = decodeAction(
    Bun.YAML.parse(fs.readFileSync(file, "utf8")),
  );
  const [step, ...others] = runs.steps;
  if (step === undefined || others.length > 0) {
    throw new Error(`${name} has not exactly one step`);
  }
  return { inputs: Object.keys(inputs), step };
}

export function readStep(workflow: string, job: string, step: string) {
  const found = readWorkflow(workflow).jobs[job]?.steps?.find(
    ({ name }) => name === step,
  );
  if (found === undefined) throw new Error(`${workflow} has no step ${step}`);
  return found;
}
