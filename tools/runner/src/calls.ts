import { z } from 'zod';

export const CALLS_REPORT = 'calls';
export const CALLS_FILE = 'calls.json';

/** A line range in a file at the head commit, 1-based and inclusive. */
export const LinesSchema = z.object({ start: z.int().positive(), end: z.int().positive() });
export type Lines = z.output<typeof LinesSchema>;

export const CallSymbolSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  path: z.string(),
  /** Where it is declared, whole. */
  lines: LinesSchema,
  line: z.int().positive()
});
export type CallSymbol = z.output<typeof CallSymbolSchema>;

export const ChangedUnitSchema = CallSymbolSchema.extend({
  status: z.enum(['added', 'changed']),
  changed: z.array(LinesSchema)
});
export type ChangedUnit = z.output<typeof ChangedUnitSchema>;

export const CallSchema = z.object({
  from: z.string(),
  to: z.string(),
  sites: z.array(
    z.object({
      line: z.int().positive(),
      new: z.boolean()
    })
  )
});
export type Call = z.output<typeof CallSchema>;

export const CallTreeNodeSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['root', 'call', 'new', 'jsx']),
  path: z.string(),
  lines: LinesSchema,
  side: z.enum(['base', 'head']),
  site: z.int().positive().nullable(),
  status: z.enum(['same', 'added', 'removed', 'moved']),
  changed: z.boolean(),
  recursive: z.boolean(),
  get children() {
    return z.array(CallTreeNodeSchema);
  }
});
export type CallTreeNode = z.output<typeof CallTreeNodeSchema>;

export const CallTreeSchema = z.object({ root: z.string(), tree: CallTreeNodeSchema });
export type CallTree = z.output<typeof CallTreeSchema>;

export const CallsReportSchema = z.object({
  sha: z.string(),
  base: z.string(),
  units: z.array(ChangedUnitSchema),
  callers: z.array(CallSymbolSchema),
  calls: z.array(CallSchema),
  trees: z.array(CallTreeSchema),
  unread: z.array(z.string())
});
export type CallsReport = z.output<typeof CallsReportSchema>;
