import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import {
  collectExportedRuleBindings,
  isRuleEndOfRule,
  ruleImportNames,
} from "../shared/rule-declaration.ts";

const RULE_SUFFIX = /Rule$/u;

/** An exported type alias at the top of a module, by name. */
function collectExportedAliases(program: ESTree.Program): Map<string, ESTree.TSTypeAliasDeclaration> {
  const aliases = new Map<string, ESTree.TSTypeAliasDeclaration>();
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const { declaration } = statement;
    if (declaration?.type === "TSTypeAliasDeclaration") aliases.set(declaration.id.name, declaration);
  }
  return aliases;
}

const ENDS = [
  { end: "input", suffix: "Input" },
  { end: "output", suffix: "Output" },
] as const;

/**
 * Require each exported `SomethingRule` to be paired with exported `type SomethingInput = rule.input<typeof
 * SomethingRule>` and `type SomethingOutput = rule.output<typeof SomethingRule>`, as a Zod schema is paired with its
 * output type.
 */
export const requireRuleIoTypesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an exported rule to export the types of what it takes and gives, inferred from it: `rule.input<typeof ThatRule>` and `rule.output<typeof ThatRule>`.",
    },
    messages: {
      missingType:
        "Rule `{{rule}}` has no paired `{{typeName}}`. Declare `export type {{typeName}} = rule.{{end}}<typeof {{rule}}>` so callers name what it {{verb}} without restating its schema.",
      handwrittenType:
        "Type `{{typeName}}` is handwritten beside rule `{{rule}}`. Replace it with `export type {{typeName}} = rule.{{end}}<typeof {{rule}}>`.",
    },
  },
  createOnce(context) {
    return {
      Program(node) {
        const ruleNames = ruleImportNames(node);
        if (ruleNames.size === 0) return;
        const rules = collectExportedRuleBindings(node, ruleNames);
        const aliases = collectExportedAliases(node);

        for (const [ruleName, ruleId] of rules) {
          const prefix = ruleName.replace(RULE_SUFFIX, "");
          // A rule that is not named as one is the naming rule's to report.
          if (prefix === ruleName || prefix === "") continue;
          for (const { end, suffix } of ENDS) {
            const typeName = `${prefix}${suffix}`;
            const data = { rule: ruleName, typeName, end, verb: end === "input" ? "takes" : "gives" };
            const alias = aliases.get(typeName);
            if (alias === undefined) {
              context.report({ node: ruleId, messageId: "missingType", data });
              continue;
            }
            if (isRuleEndOfRule(alias.typeAnnotation, end, ruleName, ruleNames)) continue;
            context.report({ node: alias.id, messageId: "handwrittenType", data });
          }
        }
      },
    };
  },
});
