import { parse } from '@babel/parser';
import { VISITOR_KEYS, type Node } from '@babel/types';
import type { Lines } from '../calls.ts';

// Source files as syntax, for what the guide reads from them without the language server: a route's steps, a
// package's exports, a route table, and the function a line is in. Parsed with Babel, with TypeScript and JSX.

const parsed = new Map<string, Node | null>();

/** A file's syntax tree; null when it doesn't parse. `key` names the text, so each is parsed once. */
export function syntaxOf(key: string, file: string, text: string): Node | null {
  if (parsed.has(key)) return parsed.get(key) ?? null;
  const plugins: ('typescript' | 'jsx')[] = /\.[cm]?[jt]sx$/.test(file) ? ['typescript', 'jsx'] : ['typescript'];
  let tree: Node | null = null;
  try {
    tree = parse(text, { sourceType: 'module', plugins, errorRecovery: true }).program;
  } catch {
    tree = null;
  }
  parsed.set(key, tree);
  return tree;
}

/** Each child node of a syntax node, by Babel's own list of where a node of its type keeps them. */
export function childrenOf(node: Node): Node[] {
  const record: Record<string, Node | Node[] | null | undefined> = Object.fromEntries(Object.entries(node));
  return (VISITOR_KEYS[node.type] ?? []).flatMap(key => {
    const value = record[key];
    if (!value) return [];
    return Array.isArray(value) ? value.filter(each => each !== null) : [value];
  });
}

/** Every node under `node`, itself first, depth first. */
export function* descendants(node: Node): Generator<Node> {
  yield node;
  for (const child of childrenOf(node)) yield* descendants(child);
}

/** The lines a node is written on; the first line, for a node the parser gave no place. */
export function linesOf(node: Node): Lines {
  return { start: node.loc?.start.line ?? 1, end: node.loc?.end.line ?? 1 };
}

/** A node as it is written. */
export function textOf(text: string, node: Node): string {
  return text.slice(node.start ?? 0, node.end ?? 0);
}

/** A string literal's value, or a template's when it has no expressions; null for anything else. */
export function stringOf(node: Node | null | undefined): string | null {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? null;
  return null;
}

/** A node's name when it is a plain identifier; null for a pattern, a computed key or anything else. */
function identifierName(node: Node): string | null {
  return node.type === 'Identifier' ? node.name : null;
}

/** The name a declaration gives: a function's or class's own, a variable's, a method's or property's key. */
function declaredName(node: Node): string | null {
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') return node.id?.name ?? null;
  if (node.type === 'VariableDeclarator') return identifierName(node.id);
  if (node.type === 'ClassMethod' || node.type === 'ObjectMethod' || node.type === 'ClassProperty') {
    return identifierName(node.key);
  }
  return null;
}

/** Whether a declaration is of something that runs: a function, a method, a class, or a variable bound to one. */
function runs(node: Node): boolean {
  if (node.type !== 'VariableDeclarator') return true;
  const bound = node.init?.type;
  return bound === 'ArrowFunctionExpression' || bound === 'FunctionExpression' || bound === 'ClassExpression';
}

/**
 * The function, method or class a line is in, by name: the innermost one, or the top-level declaration around the
 * line when it is in none (a constant, a route table); null at the top level of the file.
 */
export function enclosing(tree: Node, line: number): string | null {
  let found: string | null = null;
  let node: Node | undefined = tree;
  while (node) {
    // Down through whichever child holds the line: the outermost name is kept until something that runs is passed.
    const name = declaredName(node);
    if (name && (found === null || runs(node))) found = name;
    node = childrenOf(node).find(child => {
      const lines = linesOf(child);
      return line >= lines.start && line <= lines.end;
    });
  }
  return found;
}

/** Lines of a file, from one to another inclusive, without the indent they share. */
export function excerpt(text: string, lines: Lines): string {
  const taken = text.split('\n').slice(lines.start - 1, lines.end);
  const indents = taken.filter(line => line.trim()).map(line => line.match(/^\s*/)?.[0].length ?? 0);
  const indent = indents.length ? Math.min(...indents) : 0;
  return taken.map(line => line.slice(indent)).join('\n');
}
