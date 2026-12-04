import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import { isRuleDeclaration, ruleImportNames } from "../shared/rule-declaration.ts";

const PASCAL_CASE_RULE = /^[A-Z][A-Za-z0-9]*Rule$/u;

function suggestedRuleName(name: string): string {
  const withoutSuffix = name.replace(/rule$/iu, "");
  const head = withoutSuffix.charAt(0);
  if (head === "") return "DecisionRule";
  return `${head.toUpperCase()}${withoutSuffix.slice(1)}Rule`;
}

/** Require rule bindings (`rule({…})` from `@conservationtv/rules`) to use PascalCase names that end in `Rule`. */
export const requirePascalCaseRuleNameRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require bindings made by `rule({…})` to be PascalCase identifiers that end in `Rule`, as Zod schemas end in `Schema`.",
    },
    messages: {
      pascalCaseRule:
        "Rename `{{name}}` to PascalCase ending in `Rule` (for example `{{suggestion}}`).",
    },
  },
  createOnce(context) {
    let ruleNames: ReadonlySet<string> = new Set();

    return {
      Program(node) {
        ruleNames = ruleImportNames(node);
      },
      VariableDeclarator(node: ESTree.VariableDeclarator) {
        if (node.id.type !== "Identifier" || node.init === null) return;
        if (!isRuleDeclaration(node.init, ruleNames)) return;
        const { name } = node.id;
        if (PASCAL_CASE_RULE.test(name)) return;
        context.report({
          node: node.id,
          messageId: "pascalCaseRule",
          data: { name, suggestion: suggestedRuleName(name) },
        });
      },
    };
  },
});
