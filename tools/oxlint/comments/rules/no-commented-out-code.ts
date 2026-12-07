import { defineRule } from '@oxlint/plugins';

import { locOf, paragraphs, removalOf } from '../shared/visit.ts';

/** Reject commented-out code: git keeps what was deleted. */
export const noCommentedOutCodeRule = defineRule({
  meta: {
    type: 'suggestion',
    fixable: 'code',
    docs: { description: 'Disallow comments that are only code.' },
    schema: [],
    messages: { commentedOutCode: 'Commented-out code. Delete it: git keeps the history.' }
  },
  createOnce(context) {
    return {
      Program() {
        for (const paragraph of paragraphs(context, 'commented-code')) {
          context.report({
            loc: locOf(context, paragraph),
            messageId: 'commentedOutCode',
            fix: fixer => fixer.removeRange(removalOf(context, paragraph))
          });
        }
      }
    };
  }
});
