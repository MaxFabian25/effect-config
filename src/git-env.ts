// A Git hook sets these for its own repository, which may not be the one to list.
const GIT_LOCATION_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
]);

/** `env` for a Git command that finds its repository from the folder it runs in. */
export function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !GIT_LOCATION_VARIABLES.has(name)),
  );
}
