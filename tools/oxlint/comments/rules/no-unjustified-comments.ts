import { join, relative } from 'node:path';
import { defineRule } from '@oxlint/plugins';
import type { Context, ESTree } from '@oxlint/plugins';

import { startsLine, type Paragraph } from '../shared/classify.ts';
import { judge, PURPOSES, type CommentState, type Probabilities, type Purpose } from '../shared/jev.ts';
import { objectOf } from '../shared/settings.ts';
import { locOf, paragraphs, removalOf } from '../shared/visit.ts';

const CODE_LINES_AFTER = 15;
const memberKinds = new Set([
  'TSPropertySignature',
  'TSMethodSignature',
  'TSEnumMember',
  'PropertyDefinition',
  'MethodDefinition',
  'AccessorProperty',
  'TSIndexSignature'
]);

function isExport(node: ESTree.Node | null | undefined): boolean {
  return node?.type === 'ExportNamedDeclaration' || node?.type === 'ExportDefaultDeclaration';
}

/** Whether the paragraph is a doc comment on an exported declaration, or on a member of one. */
function documentsExport(context: Context, paragraph: Paragraph): boolean {
  const { sourceCode } = context;
  const last = paragraph.comments[paragraph.comments.length - 1];
  if (last.type !== 'Block' || !last.value.startsWith('*')) return false;
  const token = sourceCode.getTokenAfter(last);
  if (token === null) return false;
  let node = sourceCode.getNodeByRangeIndex(token.start);
  while (node?.parent && node.parent.start === token.start) node = node.parent;
  if (isExport(node)) return true;
  if (node === null || !memberKinds.has(node.type)) return false;
  const declaration = node.parent?.parent;
  return isExport(declaration) || isExport(declaration?.parent);
}

function stateOf(context: Context, paragraph: Paragraph): CommentState {
  const { sourceCode } = context;
  const first = paragraph.comments[0];
  const { start, end } = locOf(context, paragraph);
  const lines = sourceCode.text.split('\n');
  const codeBefore = startsLine(sourceCode, first) ? [] : [lines[start.line - 1].slice(0, start.column)];
  return {
    path: relative(context.cwd, context.physicalFilename),
    comment: paragraph.text,
    code: [...codeBefore, ...lines.slice(end.line, end.line + CODE_LINES_AFTER)].join('\n')
  };
}

type Finding = 'narration' | 'design' | 'contract' | 'unsaid';

/**
 * Why a comment goes, or `null` when it stays: each yes is a probability at or above `keepAt`. A comment none of the
 * first four questions places goes only when it says something the code doesn't.
 */
function findingOf(probabilities: Probabilities, exportedDoc: boolean, keepAt: number): Finding | null {
  const yes = (purpose: Purpose) => probabilities[purpose] >= keepAt;
  if (yes('external') || (exportedDoc && yes('contract'))) return null;
  const findings = (['design', 'narration', 'contract'] as const).filter(yes);
  if (findings.length > 0) {
    return findings.reduce((best, finding) => (probabilities[finding] > probabilities[best] ? finding : best));
  }
  return yes('adds') ? 'unsaid' : null;
}

function verdictOf(probabilities: Probabilities): string {
  return PURPOSES.map(purpose => `${purpose} ${probabilities[purpose].toFixed(2)}`).join(', ');
}

/**
 * Ask Jev five separate yes-or-no questions of each prose comment: does it restate the code, explain our own code,
 * state an outside constraint, document a caller's contract, say something the code doesn't? It stays when the
 * outside constraint is a yes, or the contract is a yes on a doc comment of an exported declaration. Comments the
 * other `comments/` rules decide, and licences, directives and `keep` matches, are never sent.
 */
export const noUnjustifiedCommentsRule = defineRule({
  meta: {
    type: 'suggestion',
    fixable: 'code',
    docs: {
      description: 'Disallow comments that state neither an outside constraint nor a public contract, as judged by Jev.'
    },
    schema: [
      {
        type: 'object',
        properties: { model: { type: 'string' }, keepAt: { type: 'number', minimum: 0, maximum: 1 } },
        additionalProperties: false
      }
    ],
    messages: {
      narration: 'This comment says what the code already says. Delete it. (Jev: {{verdict}})',
      design:
        'This comment explains our own code. Delete it, and make the code say it: rename, extract or type what it explains. (Jev: {{verdict}})',
      contract:
        'Only exported declarations keep contract docs. Delete it, or put the contract in a type. (Jev: {{verdict}})',
      unsaid:
        'This comment says something the code does not, but is neither an outside constraint nor a public contract. Make the code say it: a name, a type or a test. (Jev: {{verdict}})'
    }
  },
  createOnce(context) {
    return {
      Program() {
        const options = objectOf(context.options[0]);
        const keepAt = typeof options.keepAt === 'number' ? options.keepAt : 0.5;
        const model = typeof options.model === 'string' ? options.model : 'jev-1.14.0';
        const candidates = paragraphs(context, 'prose');
        if (candidates.length === 0) return;

        const verdicts = judge(
          candidates.map(paragraph => stateOf(context, paragraph)),
          model,
          join(context.cwd, 'node_modules/.cache/oxlint-comments/jev')
        );
        candidates.forEach((paragraph, index) => {
          const probabilities = verdicts[index];
          if (probabilities === null) return;
          const finding = findingOf(probabilities, documentsExport(context, paragraph), keepAt);
          if (finding === null) return;
          context.report({
            loc: locOf(context, paragraph),
            messageId: finding,
            data: { verdict: verdictOf(probabilities) },
            fix: fixer => fixer.removeRange(removalOf(context, paragraph))
          });
        });
      }
    };
  }
});
