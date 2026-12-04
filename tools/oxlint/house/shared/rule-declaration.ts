import type { ESTree } from "@oxlint/plugins";

import { unwrapExpression, unwrapType } from "./zod-schema.ts";

/** Where `rule` comes from: only a binding made by its `rule(…)` is a rule. */
const RULES_PACKAGE = "@conservationtv/rules";

/** The local names `rule` is imported under, as a value: `rule`, or whatever it is renamed to. */
export function ruleImportNames(program: ESTree.Program): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== RULES_PACKAGE) continue;
    if (statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
      if (specifier.imported.type === "Identifier" && specifier.imported.name === "rule") {
        names.add(specifier.local.name);
      }
    }
  }
  return names;
}

/** Whether an expression is `rule({…})`. */
export function isRuleDeclaration(
  expression: ESTree.Expression,
  ruleNames: ReadonlySet<string>,
): boolean {
  const call = unwrapExpression(expression);
  if (call.type !== "CallExpression" || call.callee.type !== "Identifier") return false;
  return ruleNames.has(call.callee.name);
}

/** Each exported top-level `export const Name = rule({…})`, by name: what other modules call. */
export function collectExportedRuleBindings(
  program: ESTree.Program,
  ruleNames: ReadonlySet<string>,
): Map<string, ESTree.Identifier> {
  const bindings = new Map<string, ESTree.Identifier>();
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const { declaration } = statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier" || declarator.init === null) continue;
      if (isRuleDeclaration(declarator.init, ruleNames)) bindings.set(declarator.id.name, declarator.id);
    }
  }
  return bindings;
}

/** Whether a type is `rule.input<typeof Name>` or `rule.output<typeof Name>`, by which `end` is asked for. */
export function isRuleEndOfRule(
  type: ESTree.TSType,
  end: "input" | "output",
  ruleName: string,
  ruleNames: ReadonlySet<string>,
): boolean {
  const reference = unwrapType(type);
  if (reference.type !== "TSTypeReference") return false;
  const name = reference.typeName;
  if (name.type !== "TSQualifiedName" || name.left.type !== "Identifier") return false;
  if (!ruleNames.has(name.left.name) || name.right.name !== end) return false;
  const parameters = reference.typeArguments?.params ?? [];
  const [argument] = parameters;
  if (parameters.length !== 1 || argument === undefined) return false;
  const query = unwrapType(argument);
  return (
    query.type === "TSTypeQuery" &&
    query.exprName.type === "Identifier" &&
    query.exprName.name === ruleName
  );
}
