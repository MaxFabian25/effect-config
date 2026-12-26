import { loadEnv } from "vite-plus";
import type { UserConfig } from "vite-plus";
import { ForksPoolWorker } from "vite-plus/test/node";
import type { PoolRunnerInitializer } from "vite-plus/test/node";

/** Case-insensitive glob matching Bun's built-in test file discovery (`[._]{test,spec}.*`). */
export const BUN_TEST_PATTERN: string =
  "**/*[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
    /[a-z]/g,
    (letter) => `[${letter}${letter.toUpperCase()}]`,
  );

export type BunEnvMode = "bun" | "isolated";

export interface BunVitestOptions {
  /**
   * How Vitest workers load `.env` files:
   * - `"bun"` (default): preserve Bun's `.env` / `.env.test` / `.env.test.local`, `BUN_OPTIONS`, `--preload`, and `--mode`.
   * - `"isolated"`: disable local `.env` files (`envDir: false`, `--no-env-file`) while restoring caller `BUN_TEST_OPTIONS` / `TEST_BUN_OPTIONS` for workers and child processes.
   */
  readonly envMode?: BunEnvMode;
  /** Delete `VP_VERSION` under Vitest so child `oxlint` invocations keep reading `.oxlintrc.json`. Defaults to `true`. */
  readonly deleteVpVersion?: boolean;
  /** Rewrite `import.meta.dir` and `import.meta.path` to `dirname` and `filename` via Oxc `define`. Defaults to `false`. */
  readonly bunMetaAliases?: boolean;
  /** Environment snapshot for deterministic config construction and tests. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Runtime `execArgv` snapshot for deterministic config construction and tests. Defaults to `process.execArgv`. */
  readonly execArgv?: ReadonlyArray<string>;
}

const EXPLICIT_ENV_FILE_RE =
  /(?:^|\s)["']?--(?:no-)?env-file(?:=|["']?(?:\s|$))/u;
const WORKER_ENV_FILE_RE = /^--(?:no-)?env-file(?:=|$)/u;
const DEFAULT_EXCLUDE = ["**/node_modules/**", "**/.*/**"] as const;
const DEFAULT_OXC_INCLUDE = /\.([cm]?ts|[jt]sx)$/u;

/**
 * Vitest pool initializer that defers Bun's `.env` loading and `--preload` options
 * to each test worker so `NODE_ENV`, `BUN_OPTIONS`, and `--mode` match Bun's own runner.
 */
export function bunPool(
  modeAtLaunch: string,
  callerOptions: string | undefined,
): PoolRunnerInitializer {
  const explicitFiles = EXPLICIT_ENV_FILE_RE.test(callerOptions ?? "");
  return {
    name: "bun",
    createPoolWorker(worker) {
      const env = { ...worker.env };
      env["NODE_ENV"] = modeAtLaunch;
      if (callerOptions === undefined) delete env["BUN_OPTIONS"];
      else env["BUN_OPTIONS"] = callerOptions;
      delete env["BUN_TEST_OPTIONS"];
      delete env["BUN_TEST_CALLER_MODE"];
      const execArgv = [...worker.execArgv];
      const workerFiles = execArgv.some((arg) => WORKER_ENV_FILE_RE.test(arg));
      if (!explicitFiles && !workerFiles) {
        const { mode, root } = worker.project.viteConfig;
        if (mode === "test") {
          execArgv.push(
            "--env-file=.env",
            "--env-file=.env.test",
            "--env-file=.env.test.local",
          );
        } else {
          // With the prefix "", loadEnv also returns this process's own variables,
          // such as the launcher's BUN_OPTIONS=--no-env-file.
          for (const [name, value] of Object.entries(loadEnv(mode, root, ""))) {
            if (!Object.hasOwn(worker.env, name)) env[name] = value;
          }
          execArgv.push("--no-env-file");
        }
      }
      return new ForksPoolWorker({ ...worker, env, execArgv });
    },
  };
}

/**
 * Shared Vite+ / Vitest preset for Bun repositories.
 * Keeps web app Vite build settings intact outside Vitest while applying consistent
 * test discovery, Oxc TypeScript transforms, `VP_VERSION` cleanup, and Bun environment handling.
 */
export function bunVitest(
  config: UserConfig = {},
  options: BunVitestOptions = {},
): UserConfig {
  const runtimeEnv = options.env ?? process.env;
  const runtimeExecArgv = options.execArgv ?? process.execArgv;
  const envMode: BunEnvMode = options.envMode ?? "bun";
  const deleteVpVersion = options.deleteVpVersion ?? true;
  const bunMetaAliases = options.bunMetaAliases ?? false;

  const callerMode = runtimeEnv["BUN_TEST_CALLER_MODE"];
  const callerOptions = runtimeEnv["BUN_TEST_OPTIONS"];
  const isVitest =
    runtimeEnv["VITEST"] !== undefined || callerMode !== undefined;

  if (isVitest && deleteVpVersion && options.env === undefined) {
    // Oxlint ignores .oxlintrc.json when it inherits VP_VERSION from vp.
    delete process.env["VP_VERSION"];
  }

  const isStandaloneTestConfig = config.plugins === undefined;
  const applyTestOnlyViteSettings = isVitest || isStandaloneTestConfig;

  const envConfig: Pick<UserConfig, "envDir" | "envPrefix"> = {};
  if (
    envMode === "isolated"
      ? applyTestOnlyViteSettings
      : callerMode !== undefined
  ) {
    if (config.envDir === undefined) envConfig.envDir = false;
    if (config.envPrefix === undefined) envConfig.envPrefix = [];
  }

  const baseOxcDefine = bunMetaAliases
    ? {
        "import.meta.dir": "import.meta.dirname",
        "import.meta.path": "import.meta.filename",
      }
    : undefined;

  const oxcConfig: Pick<UserConfig, "oxc"> = {};
  if (applyTestOnlyViteSettings || config.oxc !== undefined) {
    if (config.oxc === false) {
      oxcConfig.oxc = false;
    } else {
      oxcConfig.oxc = {
        include: DEFAULT_OXC_INCLUDE,
        ...(baseOxcDefine === undefined ? {} : { define: baseOxcDefine }),
        ...config.oxc,
        ...(baseOxcDefine !== undefined && config.oxc?.define !== undefined
          ? { define: { ...baseOxcDefine, ...config.oxc.define } }
          : {}),
      };
    }
  }

  const existingExecArgv = config.test?.execArgv ?? [];
  const directNoEnvFile =
    callerMode === undefined &&
    runtimeExecArgv.some((arg) => WORKER_ENV_FILE_RE.test(arg));

  let testPatch: NonNullable<UserConfig["test"]>;
  if (envMode === "isolated") {
    const isolatedExecArgv = existingExecArgv.includes("--no-env-file")
      ? [...existingExecArgv]
      : ["--no-env-file", ...existingExecArgv];
    const isolatedCallerOptions =
      runtimeEnv["BUN_TEST_OPTIONS"] ??
      runtimeEnv["TEST_BUN_OPTIONS"] ??
      (callerMode === undefined ? runtimeEnv["BUN_OPTIONS"] : undefined) ??
      "";
    testPatch = {
      include: [BUN_TEST_PATTERN],
      exclude: [...DEFAULT_EXCLUDE],
      testTimeout: 30_000,
      hookTimeout: 30_000,
      ...config.test,
      env: {
        BUN_OPTIONS: isolatedCallerOptions,
        ...config.test?.env,
      },
      execArgv: isolatedExecArgv,
    };
  } else {
    const execArgv =
      directNoEnvFile &&
      !existingExecArgv.some((a) => WORKER_ENV_FILE_RE.test(a))
        ? ["--no-env-file", ...existingExecArgv]
        : existingExecArgv.length > 0
          ? [...existingExecArgv]
          : undefined;
    testPatch = {
      pool:
        callerMode === undefined ? "forks" : bunPool(callerMode, callerOptions),
      include: [BUN_TEST_PATTERN],
      exclude: [...DEFAULT_EXCLUDE],
      testTimeout: 30_000,
      hookTimeout: 30_000,
      ...config.test,
      ...(execArgv === undefined ? {} : { execArgv }),
    };
  }

  return {
    ...config,
    ...envConfig,
    ...oxcConfig,
    test: testPatch,
  };
}
