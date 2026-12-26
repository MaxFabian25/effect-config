import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
test("b", () => { console.log("ran b"); expect(readFileSync("src/b.txt", "utf8")).toBe("fine\n"); });
