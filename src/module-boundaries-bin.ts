#!/usr/bin/env bun
import { Console, Effect } from "effect";
import { runModuleBoundariesCli } from "./module-boundaries.ts";

process.exitCode = await Effect.runPromise(
  runModuleBoundariesCli(process.argv.slice(2)).pipe(
    Effect.catch((error) =>
      Effect.as(Console.error(`Error: ${error.message}`), 2),
    ),
  ),
);
