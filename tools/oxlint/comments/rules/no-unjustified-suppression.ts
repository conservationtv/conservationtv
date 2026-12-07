import { defineRule } from '@oxlint/plugins';

import { objectOf, stringsOf } from '../shared/settings.ts';
import { locOf, paragraphs } from '../shared/visit.ts';

const DEFAULT_EXPECT_ERROR_IN = ['\\.test\\.tsx?$', '\\.test-d\\.ts$', '/tests?/'];

function suppressedRules(text: string): string[] {
  const [directive] = text.split(/\s--\s|\s--$/u);
  return directive
    .replace(/^\S+/u, '')
    .split(/[\s,]+/u)
    .filter(rule => rule !== '');
}

/**
 * Allow a lint suppression only for rules listed in `allow` (style-only or pedantic ones), and `@ts-expect-error`
 * only in type tests; `@ts-ignore` and `@ts-nocheck` never.
 */
export const noUnjustifiedSuppressionRule = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow suppressing a lint rule or a type error, except where allowed.' },
    schema: [
      {
        type: 'object',
        properties: {
          allow: { type: 'array', items: { type: 'string' } },
          expectErrorIn: { type: 'array', items: { type: 'string' } }
        },
        additionalProperties: false
      }
    ],
    messages: {
      typeIgnored: '`{{directive}}` hides type errors. Fix the types instead.',
      expectError: '`@ts-expect-error` belongs in type tests. Fix the type error instead.',
      blanket: 'A suppression must name the rules it suppresses.',
      rule: '`{{rule}}` is not on the `allow` list. Fix the code, or add the rule to `allow` if it is only style or pedantry.'
    }
  },
  createOnce(context) {
    return {
      Program() {
        const options = objectOf(context.options[0]);
        const allow = new Set(stringsOf(options.allow) ?? []);
        const expectErrorIn = (stringsOf(options.expectErrorIn) ?? DEFAULT_EXPECT_ERROR_IN).map(
          pattern => new RegExp(pattern, 'u')
        );
        for (const paragraph of paragraphs(context, 'suppression')) {
          const loc = locOf(context, paragraph);
          const directive = paragraph.text.split(/\s/u)[0];
          if (directive === '@ts-ignore' || directive === '@ts-nocheck') {
            context.report({ loc, messageId: 'typeIgnored', data: { directive } });
            continue;
          }
          if (directive === '@ts-expect-error') {
            if (!expectErrorIn.some(pattern => pattern.test(context.physicalFilename))) {
              context.report({ loc, messageId: 'expectError' });
            }
            continue;
          }
          if (directive.endsWith('-enable')) continue;
          const rules = suppressedRules(paragraph.text);
          if (rules.length === 0) context.report({ loc, messageId: 'blanket' });
          for (const rule of rules) {
            if (!allow.has(rule)) context.report({ loc, messageId: 'rule', data: { rule } });
          }
        }
      }
    };
  }
});
