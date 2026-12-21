var __create = Object.create;
var __getProtoOf = Object.getPrototypeOf;
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toESMCache_node;
var __toESMCache_esm;
var __toESM = (mod, isNodeMode, target) => {
  var canCache = mod != null && typeof mod === "object";
  if (canCache) {
    var cache = isNodeMode ? __toESMCache_node ??= new WeakMap : __toESMCache_esm ??= new WeakMap;
    var cached = cache.get(mod);
    if (cached)
      return cached;
  }
  target = mod != null ? __create(__getProtoOf(mod)) : {};
  const to = isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", { value: mod, enumerable: true }) : target;
  if (mod && typeof mod === "object" || typeof mod === "function") {
    for (let key of __getOwnPropNames(mod))
      if (!__hasOwnProp.call(to, key))
        __defProp(to, key, {
          get: __accessProp.bind(mod, key),
          enumerable: true
        });
  }
  if (canCache)
    cache.set(mod, to);
  return to;
};

// src/effect-tsgo-guard.ts
var fs = __toESM(require("node:fs"), 1);
var import_node_module = __toESM(require("node:module"), 1);
var path = __toESM(require("node:path"), 1);
var GUARDED_EXACT = new Set([
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
]);
var GUARDED_PREFIXES = [
  "oxlint/",
  "oxlint-tsgolint/",
  "@oxlint-tsgolint/",
  "@oxlint/",
  "typescript/",
  "@typescript/",
  "@effect/tsgo/",
  "@effect/tsgo-"
];
function isGuardedRequest(request) {
  if (request.length === 0)
    return false;
  if (GUARDED_EXACT.has(request))
    return true;
  for (const prefix of GUARDED_PREFIXES) {
    if (request.startsWith(prefix))
      return true;
  }
  return false;
}
function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}
function isWithinDir(candidate, dir) {
  if (dir.length === 0)
    return false;
  const rel = path.relative(dir, candidate);
  return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
function readInternalResolveFilename(mod) {
  const value = Reflect.get(mod, "_resolveFilename");
  if (typeof value !== "function")
    return;
  return value;
}
var rawBundled = process.env["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] ?? "";
var bundledDirs = rawBundled.split(path.delimiter).filter((entry) => entry.length > 0);
var rawProjectRoot = process.env["EFFECT_CONFIG_PROJECT_ROOT"] ?? "";
var originalResolveFilename = readInternalResolveFilename(import_node_module.default);
if (bundledDirs.length > 0 && originalResolveFilename !== undefined) {
  const realBundledDirs = bundledDirs.map(safeRealpath);
  const realProjectRoot = rawProjectRoot.length > 0 ? safeRealpath(rawProjectRoot) : "";
  const resolveFromBundled = (request, parent, isMain) => {
    for (const dir of bundledDirs) {
      try {
        return originalResolveFilename.call(import_node_module.default, request, parent, isMain, {
          paths: [dir]
        });
      } catch {}
    }
    return;
  };
  const isTrustedResolution = (resolved) => {
    const resolvedAbs = path.resolve(resolved);
    const resolvedReal = safeRealpath(resolved);
    if (realProjectRoot.length > 0 && (isWithinDir(resolvedAbs, realProjectRoot) || isWithinDir(resolvedReal, realProjectRoot))) {
      return true;
    }
    for (const dir of realBundledDirs) {
      if (isWithinDir(resolvedAbs, dir) || isWithinDir(resolvedReal, dir)) {
        return true;
      }
    }
    return false;
  };
  const guardedResolveFilename = function(request, parent, isMain, options) {
    if (!isGuardedRequest(request) || options !== undefined && Array.isArray(options.paths)) {
      return originalResolveFilename.call(this, request, parent, isMain, options);
    }
    try {
      const resolved = originalResolveFilename.call(this, request, parent, isMain, options);
      if (isTrustedResolution(resolved)) {
        return resolved;
      }
      const bundled = resolveFromBundled(request, parent, isMain);
      return bundled ?? resolved;
    } catch (error) {
      const bundled = resolveFromBundled(request, parent, isMain);
      if (bundled !== undefined) {
        return bundled;
      }
      throw error;
    }
  };
  Reflect.set(import_node_module.default, "_resolveFilename", guardedResolveFilename);
}
