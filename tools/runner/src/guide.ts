import { z } from 'zod';
import { CallTreeNodeSchema, LinesSchema } from './calls.ts';
import { categories } from './classify.ts';
import { OperationDocSchema } from './operation-docs.ts';

// The guide report (src/report-guide.ts): a pull request laid out to be read, a page per app or package, each page in
// stages from what the package asks of the world down to what it stores. Every changed file is in exactly one stage of
// one page, so reading every page to its end is reading the whole pull request. What a stage says beyond its files
// (an operation as a client calls it, a route's middleware, a table's shape) is worked out from the checkout, never
// written by hand. Uploaded as `guide.json` under `<commit>/guide/`. Browser-safe: the review tool parses it.

export const GUIDE_REPORT = 'guide';
export const GUIDE_FILE = 'guide.json';
export const NOTES_FILE = 'notes.json';

export const ChangeSchema = z.enum(['added', 'changed', 'removed']);
export type Change = z.output<typeof ChangeSchema>;

/** A use of something in the workspace's own code: where, in what, and whether the pull request wrote the line. */
export const UsageSchema = z.object({
  page: z.string(),
  path: z.string(),
  line: z.int().positive(),
  within: z.string().nullable(),
  new: z.boolean(),
  text: z.string()
});
export type Usage = z.output<typeof UsageSchema>;

export const OperationCallSchema = z.object({
  /** The API's page. */
  page: z.string(),
  operation: z.string(),
  line: z.int().positive(),
  changed: z.boolean()
});
export type OperationCall = z.output<typeof OperationCallSchema>;

export const UserSchema = z.object({
  label: z.string(),
  path: z.string(),
  line: z.int().positive(),
  unit: z.string().nullable()
});
export type User = z.output<typeof UserSchema>;

export const GuideUnitSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  line: z.int().positive(),
  lines: LinesSchema,
  status: z.enum(['added', 'changed']),
  usedBy: z.array(UserSchema),
  tables: z.array(z.string()),
  calls: z.array(OperationCallSchema)
});
export type GuideUnit = z.output<typeof GuideUnitSchema>;

export const GuideFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.enum(['added', 'removed', 'modified', 'renamed']),
  additions: z.int(),
  deletions: z.int(),
  category: z.enum(categories),
  generator: z.string().nullable(),
  group: z.string(),
  folded: z.boolean(),
  units: z.array(GuideUnitSchema),
  calls: z.array(OperationCallSchema)
});
export type GuideFile = z.output<typeof GuideFileSchema>;

// Packages and environment.

export const DependencyChangeSchema = z.object({
  name: z.string(),
  group: z.string(),
  change: ChangeSchema,
  /** As package.json has it: a range, `catalog:` or `workspace:*`. */
  before: z.string().nullable(),
  after: z.string().nullable(),
  catalogBefore: z.string().nullable(),
  catalogAfter: z.string().nullable(),
  workspace: z.boolean()
});
export type DependencyChange = z.output<typeof DependencyChangeSchema>;

export const ScriptChangeSchema = z.object({
  name: z.string(),
  change: ChangeSchema,
  before: z.string().nullable(),
  after: z.string().nullable()
});
export type ScriptChange = z.output<typeof ScriptChangeSchema>;

export const EnvironmentChangeSchema = z.object({
  name: z.string(),
  change: z.enum(['added', 'removed']),
  path: z.string(),
  line: z.int().positive(),
  kind: z.string().nullable()
});
export type EnvironmentChange = z.output<typeof EnvironmentChangeSchema>;

export const OperationGuideSchema = z.object({
  key: z.string(),
  id: z.string(),
  version: z.int(),
  change: ChangeSchema,
  method: z.string(),
  path: z.string(),
  summary: z.string().nullable(),
  released: z.string().nullable(),
  before: OperationDocSchema.nullable(),
  after: OperationDocSchema.nullable(),
  sdk: z.string(),
  cli: z.array(z.string()),
  route: z.string().nullable(),
  declared: z.object({ path: z.string(), line: z.int().positive() }).nullable(),
  usedBy: z.array(UsageSchema)
});
export type OperationGuide = z.output<typeof OperationGuideSchema>;

export const ExportGuideSchema = z.object({
  name: z.string(),
  /** `function`, `const`, `class`, `type`, `interface`… */
  kind: z.string(),
  change: ChangeSchema,
  entry: z.string(),
  path: z.string(),
  lines: LinesSchema,
  signature: z.string(),
  usedBy: z.array(UsageSchema)
});
export type ExportGuide = z.output<typeof ExportGuideSchema>;

export const RouteStepSchema = z.object({
  label: z.string(),
  status: z.enum(['same', 'added', 'removed'])
});
export type RouteStep = z.output<typeof RouteStepSchema>;

export const RouteGuideSchema = z.object({
  id: z.string(),
  method: z.string(),
  path: z.string(),
  operation: z.string().nullable(),
  change: ChangeSchema,
  file: z.string(),
  lines: LinesSchema,
  steps: z.array(RouteStepSchema),
  tree: CallTreeNodeSchema.nullable()
});
export type RouteGuide = z.output<typeof RouteGuideSchema>;

// Database.

export const ColumnChangeSchema = z.object({
  name: z.string(),
  change: ChangeSchema,
  type: z.string(),
  notNull: z.boolean(),
  default: z.string().nullable(),
  /** What an altered column was, in a line. */
  was: z.string().nullable()
});
export type ColumnChange = z.output<typeof ColumnChangeSchema>;

export const ConstraintChangeSchema = z.object({
  kind: z.string(),
  name: z.string(),
  change: ChangeSchema,
  detail: z.string()
});
export type ConstraintChange = z.output<typeof ConstraintChangeSchema>;

export const TableChangeSchema = z.object({
  table: z.string(),
  change: ChangeSchema,
  columns: z.array(ColumnChangeSchema),
  constraints: z.array(ConstraintChangeSchema),
  /** Changed units that name the table, across the page. */
  usedBy: z.array(UserSchema)
});
export type TableChange = z.output<typeof TableChangeSchema>;

export const StatementSchema = z.object({
  kind: z.string(),
  line: z.int().positive(),
  /** The statement, shortened to a line. */
  text: z.string(),
  flag: z.enum(['data', 'destructive']).nullable()
});
export type Statement = z.output<typeof StatementSchema>;

export const MigrationGuideSchema = z.object({
  name: z.string(),
  path: z.string(),
  generator: z.string().nullable(),
  tables: z.array(TableChangeSchema),
  statements: z.array(StatementSchema),
  against: z.object({ path: z.string(), patch: z.string(), additions: z.int(), deletions: z.int() }).nullable()
});
export type MigrationGuide = z.output<typeof MigrationGuideSchema>;

export const ScreenShotSchema = z.object({
  scenario: z.string(),
  theme: z.string(),
  viewport: z.string(),
  file: z.string(),
  issues: z.array(z.string())
});
export type ScreenShot = z.output<typeof ScreenShotSchema>;

export const ScreenGuideSchema = z.object({
  path: z.string(),
  file: z.string(),
  change: ChangeSchema,
  layouts: z.array(z.string()),
  calls: z.array(OperationCallSchema),
  shots: z.array(ScreenShotSchema).default([])
});
export type ScreenGuide = z.output<typeof ScreenGuideSchema>;

const stageBase = {
  id: z.string(),
  title: z.string(),
  blurb: z.string(),
  files: z.array(GuideFileSchema)
};

export const PackagesStageSchema = z.object({
  ...stageBase,
  kind: z.literal('packages'),
  dependencies: z.array(DependencyChangeSchema),
  scripts: z.array(ScriptChangeSchema),
  environment: z.array(EnvironmentChangeSchema)
});
export type PackagesStage = z.output<typeof PackagesStageSchema>;

export const OperationsStageSchema = z.object({
  ...stageBase,
  kind: z.literal('operations'),
  operations: z.array(OperationGuideSchema),
  generated: z.array(GuideFileSchema)
});
export type OperationsStage = z.output<typeof OperationsStageSchema>;

export const ExportsStageSchema = z.object({
  ...stageBase,
  kind: z.literal('exports'),
  exports: z.array(ExportGuideSchema)
});
export type ExportsStage = z.output<typeof ExportsStageSchema>;

export const RoutesStageSchema = z.object({
  ...stageBase,
  kind: z.literal('routes'),
  routes: z.array(RouteGuideSchema)
});
export type RoutesStage = z.output<typeof RoutesStageSchema>;

export const ScreensStageSchema = z.object({
  ...stageBase,
  kind: z.literal('screens'),
  screens: z.array(ScreenGuideSchema)
});
export type ScreensStage = z.output<typeof ScreensStageSchema>;

export const DatabaseStageSchema = z.object({
  ...stageBase,
  kind: z.literal('database'),
  migrations: z.array(MigrationGuideSchema)
});
export type DatabaseStage = z.output<typeof DatabaseStageSchema>;

export const CodeStageSchema = z.object({ ...stageBase, kind: z.literal('code') });
export type CodeStage = z.output<typeof CodeStageSchema>;

export const StageSchema = z.discriminatedUnion('kind', [
  PackagesStageSchema,
  OperationsStageSchema,
  ExportsStageSchema,
  RoutesStageSchema,
  ScreensStageSchema,
  DatabaseStageSchema,
  CodeStageSchema
]);
export type Stage = z.output<typeof StageSchema>;
export type StageKind = Stage['kind'];

export const GuidePageSchema = z.object({
  id: z.string(),
  name: z.string(),
  dir: z.string(),
  description: z.string().nullable(),
  layout: z.enum(['api', 'web', 'library', 'repository']),
  dependsOn: z.array(z.string()),
  stages: z.array(StageSchema)
});
export type GuidePage = z.output<typeof GuidePageSchema>;

export const GuideReportSchema = z.object({
  sha: z.string(),
  base: z.string(),
  pages: z.array(GuidePageSchema)
});
export type GuideReport = z.output<typeof GuideReportSchema>;

export const NoteSchema = z.object({
  says: z.string(),
  checks: z.array(z.string())
});
export type Note = z.output<typeof NoteSchema>;

export const PageNotesSchema = z.object({
  summary: z.string(),
  stages: z.record(z.string(), z.string()),
  items: z.record(z.string(), NoteSchema)
});
export type PageNotes = z.output<typeof PageNotesSchema>;

export const GuideNotesSchema = z.object({
  sha: z.string(),
  /** What wrote them. */
  by: z.string(),
  pages: z.record(z.string(), PageNotesSchema)
});
export type GuideNotes = z.output<typeof GuideNotesSchema>;
