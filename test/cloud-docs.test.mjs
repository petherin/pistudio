// Keeps the setup instructions in step with the files they describe.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("every make command the docs and app mention exists", () => {
  const targets = new Set([...read("Makefile").matchAll(/^([a-z-]+):/gm)].map((m) => m[1]));
  const files = ["README.md", "public/index.html", ...fs.readdirSync(path.join(root, "lib")).map((f) => `lib/${f}`)];
  for (const file of files) {
    // Only commands: in backticks, at the start of a line or string, or after "run:".
    for (const [, target] of read(file).matchAll(/(?:^|[`"]|: )make ([a-z][a-z-]*)/gm)) assert.ok(targets.has(target), `${file} mentions make ${target}`);
  }
});
