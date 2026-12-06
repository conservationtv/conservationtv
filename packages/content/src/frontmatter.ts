import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { CATEGORIES, LAYOUTS } from './parts.ts';

/** What a document says about itself above its text. Unknown keys fail the build, so a typo can't go unnoticed. */
export const FrontmatterSchema = z.strictObject({
  /** For link previews, search results and lists of documents. */
  description: z.string().min(1),
  /** The badge above the title: a fix, a guide or a tip. */
  category: z.enum(CATEGORIES).optional(),
  /** Set only when every claim was read against its source that day. */
  checked: z.iso.date().optional(),
  layout: z.enum(LAYOUTS).default('sections'),
  order: z.number().int().default(0)
});
export type Frontmatter = z.output<typeof FrontmatterSchema>;

export interface SplitSource {
  readonly frontmatter: Frontmatter;
  readonly body: string;
  /** How many lines the frontmatter took, so positions in the body can be reported as lines of the file. */
  readonly lineOffset: number;
}

/** Splits the `---` fenced YAML off the top of a document and checks it. Every document needs one. */
export function splitFrontmatter(source: string, filePath: string): SplitSource {
  const lines = source.split(/\r?\n/);
  if (lines[0] !== '---') {
    throw new Error(`${filePath}: a document starts with --- frontmatter, giving at least its description`);
  }
  const closing = lines.indexOf('---', 1);
  if (closing === -1) throw new Error(`${filePath}: the frontmatter is not closed with ---`);

  const yaml = lines.slice(1, closing).join('\n');
  const parsed = parseYaml(yaml);
  const result = FrontmatterSchema.safeParse(parsed ?? {});
  if (!result.success) {
    throw new Error(`${filePath}: frontmatter: ${z.prettifyError(result.error)}`);
  }
  return {
    frontmatter: result.data,
    body: lines.slice(closing + 1).join('\n'),
    lineOffset: closing + 1
  };
}
