import * as path from "node:path";
import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const DEFAULT_VENDOR_PREFIXES = [
  "@aws-sdk/",
  "@azure/",
  "@cloudflare/",
  "cloudflare:",
  "@google-cloud/",
  "@vercel/",
  "@supabase/",
  "@alchemy.run/",
  "alchemy/",
] as const;

const DEFAULT_VENDOR_EXACT = new Set<string>(["alchemy"]);

const DEFAULT_SCOPED_DIRS = ["src"] as const;

function toRepoRelativePath(cwd: string, filename: string): string {
  const rel =
    cwd.length > 0 && path.isAbsolute(filename)
      ? path.relative(cwd, filename)
      : filename;
  return rel.replaceAll("\\", "/");
}

function isInsideScopedDir(
  cwd: string,
  filename: string,
  scopedDirs: readonly string[],
): boolean {
  const normalized = toRepoRelativePath(cwd, filename);
  if (normalized.startsWith("../") || normalized === "..") {
    return false;
  }
  for (const dir of scopedDirs) {
    const clean = dir.replaceAll(/^\/+|\/+$/gu, "");
    if (clean.length === 0) continue;
    if (
      normalized.startsWith(`${clean}/`) ||
      normalized.includes(`/${clean}/`)
    ) {
      return true;
    }
  }
  return false;
}

function isVendorSpecifier(specifier: string): boolean {
  if (DEFAULT_VENDOR_EXACT.has(specifier)) return true;
  for (const prefix of DEFAULT_VENDOR_PREFIXES) {
    if (specifier.startsWith(prefix)) return true;
  }
  return false;
}

/** Enforce cloud-free Universal Plug application code inside src/. */
export const noCloudSdkInSrcRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow cloud-vendor and infrastructure SDK imports inside src/ so Universal Plug application code stays cloud-free.",
    },
    messages: {
      vendorImport:
        'Cloud or infrastructure SDK import "{{specifier}}" is disallowed inside `src/`. Keep cloud adapters in the composition root (such as `alchemy.run.ts` or `infra/`).',
    },
  },
  createOnce(context) {
    const checkSource = (node: ESTree.Node, specifier: string) => {
      if (
        !isInsideScopedDir(context.cwd, context.filename, DEFAULT_SCOPED_DIRS)
      ) {
        return;
      }
      if (!isVendorSpecifier(specifier)) return;
      context.report({
        node,
        messageId: "vendorImport",
        data: { specifier },
      });
    };

    return {
      ImportDeclaration(node) {
        if (typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null && typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ExportAllDeclaration(node) {
        if (typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ImportExpression(node) {
        if (
          node.source.type === "Literal" &&
          typeof node.source.value === "string"
        ) {
          checkSource(node.source, node.source.value);
        }
      },
    };
  },
});
