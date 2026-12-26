// Names tests/X.test.ts for a change of src/X.txt.
const changed = Bun.spawnSync(["git", "diff", "--name-only", process.env["BASE_SHA"] ?? "", "--", "."]).stdout.toString();
console.log(JSON.stringify([...changed.matchAll(/src\/(\w+)\.txt/g)].map(([, name]) => `sample/tests/${name}.test.ts`.replace("sample/", ""))));
