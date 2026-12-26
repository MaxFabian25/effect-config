import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
test("a", () => { console.log("ran a"); expect(readFileSync("src/a.txt", "utf8")).toBe("fine\n"); });
