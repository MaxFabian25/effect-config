// src/vitest.ts
import { loadEnv } from "vite-plus";
import { ForksPoolWorker } from "vite-plus/test/node";
var BUN_TEST_PATTERN = "**/*[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
var EXPLICIT_ENV_FILE_RE = /(?:^|\s)["']?--(?:no-)?env-file(?:=|["']?(?:\s|$))/u;
var WORKER_ENV_FILE_RE = /^--(?:no-)?env-file(?:=|$)/u;
var DEFAULT_EXCLUDE = ["**/node_modules/**", "**/.*/**"];
var DEFAULT_OXC_INCLUDE = /\.([cm]?ts|[jt]sx)$/u;
function bunPool(modeAtLaunch, callerOptions) {
  const explicitFiles = EXPLICIT_ENV_FILE_RE.test(callerOptions ?? "");
  return {
    name: "bun",
    createPoolWorker(worker) {
      const env = { ...worker.env };
      env["NODE_ENV"] = modeAtLaunch;
      if (callerOptions === undefined)
        delete env["BUN_OPTIONS"];
      else
        env["BUN_OPTIONS"] = callerOptions;
      delete env["BUN_TEST_OPTIONS"];
      delete env["BUN_TEST_CALLER_MODE"];
      const execArgv = [...worker.execArgv];
      const workerFiles = execArgv.some((arg) => WORKER_ENV_FILE_RE.test(arg));
      if (!explicitFiles && !workerFiles) {
        const { mode, root } = worker.project.viteConfig;
        if (mode === "test") {
          execArgv.push("--env-file=.env", "--env-file=.env.test", "--env-file=.env.test.local");
        } else {
          for (const [name, value] of Object.entries(loadEnv(mode, root, ""))) {
            if (!Object.hasOwn(worker.env, name))
              env[name] = value;
          }
          execArgv.push("--no-env-file");
        }
      }
      return new ForksPoolWorker({ ...worker, env, execArgv });
    }
  };
}
function bunVitest(config = {}, options = {}) {
  const runtimeEnv = options.env ?? process.env;
  const runtimeExecArgv = options.execArgv ?? process.execArgv;
  const envMode = options.envMode ?? "bun";
  const deleteVpVersion = options.deleteVpVersion ?? true;
  const bunMetaAliases = options.bunMetaAliases ?? false;
  const callerMode = runtimeEnv["BUN_TEST_CALLER_MODE"];
  const callerOptions = runtimeEnv["BUN_TEST_OPTIONS"];
  const isVitest = runtimeEnv["VITEST"] !== undefined || callerMode !== undefined;
  if (isVitest && deleteVpVersion && options.env === undefined) {
    delete process.env["VP_VERSION"];
  }
  const isStandaloneTestConfig = config.plugins === undefined;
  const applyTestOnlyViteSettings = isVitest || isStandaloneTestConfig;
  const envConfig = {};
  if (envMode === "isolated" ? applyTestOnlyViteSettings : callerMode !== undefined) {
    if (config.envDir === undefined)
      envConfig.envDir = false;
    if (config.envPrefix === undefined)
      envConfig.envPrefix = [];
  }
  const baseOxcDefine = bunMetaAliases ? {
    "import.meta.dir": "import.meta.dirname",
    "import.meta.path": "import.meta.filename"
  } : undefined;
  const oxcConfig = {};
  if (applyTestOnlyViteSettings || config.oxc !== undefined) {
    if (config.oxc === false) {
      oxcConfig.oxc = false;
    } else {
      oxcConfig.oxc = {
        include: DEFAULT_OXC_INCLUDE,
        ...baseOxcDefine === undefined ? {} : { define: baseOxcDefine },
        ...config.oxc,
        ...baseOxcDefine !== undefined && config.oxc?.define !== undefined ? { define: { ...baseOxcDefine, ...config.oxc.define } } : {}
      };
    }
  }
  const existingExecArgv = config.test?.execArgv ?? [];
  const directNoEnvFile = callerMode === undefined && runtimeExecArgv.some((arg) => WORKER_ENV_FILE_RE.test(arg));
  let testPatch;
  if (envMode === "isolated") {
    const isolatedExecArgv = existingExecArgv.includes("--no-env-file") ? [...existingExecArgv] : ["--no-env-file", ...existingExecArgv];
    const isolatedCallerOptions = runtimeEnv["BUN_TEST_OPTIONS"] ?? runtimeEnv["TEST_BUN_OPTIONS"] ?? (callerMode === undefined ? runtimeEnv["BUN_OPTIONS"] : undefined) ?? "";
    testPatch = {
      include: [BUN_TEST_PATTERN],
      exclude: [...DEFAULT_EXCLUDE],
      testTimeout: 30000,
      hookTimeout: 30000,
      ...config.test,
      env: {
        BUN_OPTIONS: isolatedCallerOptions,
        ...config.test?.env
      },
      execArgv: isolatedExecArgv
    };
  } else {
    const execArgv = directNoEnvFile && !existingExecArgv.some((a) => WORKER_ENV_FILE_RE.test(a)) ? ["--no-env-file", ...existingExecArgv] : existingExecArgv.length > 0 ? [...existingExecArgv] : undefined;
    testPatch = {
      pool: callerMode === undefined ? "forks" : bunPool(callerMode, callerOptions),
      include: [BUN_TEST_PATTERN],
      exclude: [...DEFAULT_EXCLUDE],
      testTimeout: 30000,
      hookTimeout: 30000,
      ...config.test,
      ...execArgv === undefined ? {} : { execArgv }
    };
  }
  return {
    ...config,
    ...envConfig,
    ...oxcConfig,
    test: testPatch
  };
}
export {
  BUN_TEST_PATTERN,
  bunPool,
  bunVitest
};
