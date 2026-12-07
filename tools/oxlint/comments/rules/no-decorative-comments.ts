import { defineRule } from '@oxlint/plugins';

import { locOf, paragraphs, removalOf } from '../shared/visit.ts';

/** Reject banners, rulers, regions and empty comments. */
export const noDecorativeCommentsRule = defineRule({
  meta: {
    type: 'suggestion',
    fixable: 'code',
    docs: { description: 'Disallow banners, rulers, `#region` markers and empty comments.' },
    schema: [],
    messages: {
      decorative: 'Decorative comment. Delete it; a file that needs sections wants splitting.'
    }
  },
  createOnce(context) {
    return {
      Program() {
        for (const paragraph of paragraphs(context, 'decoration')) {
          context.report({
            loc: locOf(context, paragraph),
            messageId: 'decorative',
            fix: fixer => fixer.removeRange(removalOf(context, paragraph))
          });
        }
      }
    };
  }
});
