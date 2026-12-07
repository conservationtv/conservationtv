import type { Context, ESTree, Location } from '@oxlint/plugins';

import { paragraphsOf, type CommentKind, type Paragraph } from './classify.ts';
import { inScope } from './scope.ts';
import { settingsOf } from './settings.ts';

/** The file's in-scope paragraphs of the given kind. */
export function paragraphs(context: Context, kind: CommentKind): Paragraph[] {
  const { keep } = settingsOf(context);
  return paragraphsOf(context.sourceCode, keep).filter(
    paragraph => paragraph.kind === kind && inScope(context, paragraph.comments)
  );
}

function jsxContainerOf(context: Context, offset: number): ESTree.Node | null {
  let node = context.sourceCode.getNodeByRangeIndex(offset);
  if (node?.type === 'JSXEmptyExpression') node = node.parent;
  return node?.type === 'JSXExpressionContainer' && node.expression.type === 'JSXEmptyExpression' ? node : null;
}

/**
 * The range that deletes the paragraph: its whole lines when nothing else is on them, the `{…}` around it in JSX, and
 * otherwise the comment and the spaces before it.
 */
export function removalOf(context: Context, paragraph: Paragraph): [number, number] {
  const { text } = context.sourceCode;
  const container = jsxContainerOf(context, paragraph.comments[0].start);
  let start = container?.start ?? paragraph.comments[0].start;
  let end = container?.end ?? paragraph.comments[paragraph.comments.length - 1].end;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline;
  const aloneOnLines = text.slice(lineStart, start).trim() === '' && text.slice(end, lineEnd).trim() === '';
  if (aloneOnLines) return [lineStart, newline === -1 ? text.length : newline + 1];
  while (start > lineStart && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
  if (start === lineStart) while (end < lineEnd && (text[end] === ' ' || text[end] === '\t')) end++;
  return [start, end];
}

export function locOf(context: Context, paragraph: Paragraph): Location {
  const { sourceCode } = context;
  return {
    start: sourceCode.getLoc(paragraph.comments[0]).start,
    end: sourceCode.getLoc(paragraph.comments[paragraph.comments.length - 1]).end
  };
}
