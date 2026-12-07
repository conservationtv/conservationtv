import { defineRule } from '@oxlint/plugins';

import { locOf, paragraphs, removalOf } from '../shared/visit.ts';

/** Reject TODO, FIXME, HACK and XXX comments. */
export const noTodoCommentsRule = defineRule({
  meta: {
    type: 'suggestion',
    fixable: 'code',
    docs: { description: 'Disallow TODO, FIXME, HACK and XXX comments.' },
    schema: [],
    messages: { todo: 'Fix it now, or move it to an issue and delete the comment.' }
  },
  createOnce(context) {
    return {
      Program() {
        for (const paragraph of paragraphs(context, 'todo')) {
          context.report({
            loc: locOf(context, paragraph),
            messageId: 'todo',
            fix: fixer => fixer.removeRange(removalOf(context, paragraph))
          });
        }
      }
    };
  }
});
