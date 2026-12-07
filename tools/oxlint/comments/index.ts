import { eslintCompatPlugin } from '@oxlint/plugins';

import { noCommentedOutCodeRule } from './rules/no-commented-out-code.ts';
import { noDecorativeCommentsRule } from './rules/no-decorative-comments.ts';
import { noTodoCommentsRule } from './rules/no-todo-comments.ts';
import { noUnjustifiedCommentsRule } from './rules/no-unjustified-comments.ts';
import { noUnjustifiedSuppressionRule } from './rules/no-unjustified-suppression.ts';

/** pstack's no-comments rules: decided by pattern where they can be, by Jev where they can't. */
const commentsPlugin = eslintCompatPlugin({
  meta: { name: 'comments' },
  rules: {
    'no-commented-out-code': noCommentedOutCodeRule,
    'no-decorative-comments': noDecorativeCommentsRule,
    'no-todo-comments': noTodoCommentsRule,
    'no-unjustified-comments': noUnjustifiedCommentsRule,
    'no-unjustified-suppression': noUnjustifiedSuppressionRule
  }
});

export default commentsPlugin;
