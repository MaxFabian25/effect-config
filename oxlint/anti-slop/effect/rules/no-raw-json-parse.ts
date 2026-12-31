import { defineRule } from "@oxlint/plugins";
import { isInsideAnyEffectCallback } from "../shared/effect-callbacks.ts";
import { folderAround } from "../../shared/in-folder.ts";

import type { ESTree } from "@oxlint/plugins";

function isJsonParseCall(node: ESTree.CallExpression): boolean {
  const callee = node.callee;
  if (callee.type !== "MemberExpression") return false;
  if (callee.object.type !== "Identifier" || callee.object.name !== "JSON") {
    return false;
  }
  if (!callee.computed) {
    return (
      callee.property.type === "Identifier" && callee.property.name === "parse"
    );
  }
  return (
    callee.property.type === "Literal" && callee.property.value === "parse"
  );
}

const DEFAULT_FOLDERS: ReadonlyArray<string> = ["src"];

function configuredFolders(option: unknown): ReadonlyArray<string> {
  if (typeof option !== "object" || option === null || !("folders" in option)) {
    return DEFAULT_FOLDERS;
  }
  const { folders } = option;
  return Array.isArray(folders)
    ? [
        ...DEFAULT_FOLDERS,
        ...folders.filter((folder) => typeof folder === "string"),
      ]
    : DEFAULT_FOLDERS;
}

/** Disallow raw JSON.parse inside `src`, inside the folders that the option adds, or inside any Effect callback. */
export const noRawJsonParseRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow raw JSON.parse(...) inside src/**, the folders that the option adds, and inside Effect callbacks so JSON boundaries decode through Schema.fromJsonString.",
    },
    messages: {
      rawJsonParse:
        "Avoid raw `JSON.parse(...)` {{place}} because it bypasses Schema validation and throws an untyped SyntaxError. Use `Schema.decodeUnknownEffect(Schema.fromJsonString(...))` or `Schema.decodeUnknownSync(Schema.fromJsonString(...))` instead.",
    },
    schema: [
      {
        type: "object",
        properties: {
          folders: {
            type: "array",
            items: { type: "string", minLength: 1, pattern: "^[^*]*$" },
            minItems: 1,
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ folders: ["src"] }],
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonParseCall(node)) return;
        const folder = folderAround(
          context.cwd,
          context.filename,
          configuredFolders(context.options?.[0]),
        );
        if (folder === undefined && !isInsideAnyEffectCallback(node)) return;
        context.report({
          node,
          messageId: "rawJsonParse",
          data: {
            place:
              folder === undefined
                ? "in an Effect callback"
                : `in \`${folder}\``,
          },
        });
      },
    };
  },
});
