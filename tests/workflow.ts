import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";

const Step = Schema.Struct({
  name: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  "timeout-minutes": Schema.optional(Schema.Unknown),
});
const Job = Schema.Struct({
  "runs-on": Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  permissions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  concurrency: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  "timeout-minutes": Schema.optional(Schema.Unknown),
  steps: Schema.optional(Schema.Array(Step)),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- the tests look at a few keys of a workflow
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    permissions: Schema.Record(Schema.String, Schema.String),
    jobs: Schema.Record(Schema.String, Job),
  }),
  { onExcessProperty: "ignore" },
);

export const WORKFLOWS = path.resolve(import.meta.dir, "../.github/workflows");

export function readWorkflow(name: string) {
  const text = fs.readFileSync(path.join(WORKFLOWS, name), "utf8");
  return decode(Bun.YAML.parse(text));
}

export function readStep(workflow: string, job: string, step: string) {
  const found = readWorkflow(workflow).jobs[job]?.steps?.find(
    ({ name }) => name === step,
  );
  if (found === undefined) throw new Error(`${workflow} has no step ${step}`);
  return found;
}
