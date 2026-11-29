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
/** What an agent wrote about the guide's stages and items, uploaded beside it when one was asked to. */
export const NOTES_FILE = 'notes.json';

export const ChangeSchema = z.enum(['added', 'changed', 'removed']);
export type Change = z.output<typeof ChangeSchema>;

/** A use of something in the workspace's own code: where, in what, and whether the pull request wrote the line. */
export const UsageSchema = z.object({
  /** The page of the project the use is in. */
  page: z.string(),
  path: z.string(),
  line: z.int().positive(),
  /** The function or component around it, when it is in one. */
  within: z.string().nullable(),
  new: z.boolean(),
  /** The lines of the use, as written, trimmed of their shared indent. */
  text: z.string()
});
export type Usage = z.output<typeof UsageSchema>;

/** An operation an SDK client is asked for in code: `organisations.cameras.create@2`, and the API it is of. */
export const OperationCallSchema = z.object({
  /** The API's page. */
  page: z.string(),
  operation: z.string(),
  line: z.int().positive(),
  /** The pull request changes this operation's contract. */
  changed: z.boolean()
});
export type OperationCall = z.output<typeof OperationCallSchema>;

/** Something a changed unit is used by: a route, a screen, another changed unit, or unchanged code. */
export const UserSchema = z.object({
  /** How it reads: `POST /organisations/{id}/chat-uses`, `useCommand`, `<OutputParts>`. */
  label: z.string(),
  path: z.string(),
  line: z.int().positive(),
  /** A changed unit's id, to link to where it is read; null for unchanged code. */
  unit: z.string().nullable()
});
export type User = z.output<typeof UserSchema>;

/** A function, method, component or multi-line value the pull request added or changed, in a file of a stage. */
export const GuideUnitSchema = z.object({
  /** The calls report's id for it. */
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  line: z.int().positive(),
  lines: LinesSchema,
  status: z.enum(['added', 'changed']),
  /** What uses it, nearest first. */
  usedBy: z.array(UserSchema),
  /** The database tables it names. */
  tables: z.array(z.string()),
  /** The API operations it asks a client for. */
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
  /** The directory it is read with, relative to the project: files of a group are drawn together. */
  group: z.string(),
  /** Folded until opened: generated output, lockfiles, snapshots. */
  folded: z.boolean(),
  units: z.array(GuideUnitSchema),
  /** Operations asked for outside any unit: at the top level of the file. */
  calls: z.array(OperationCallSchema)
});
export type GuideFile = z.output<typeof GuideFileSchema>;

// Packages and environment.

export const DependencyChangeSchema = z.object({
  name: z.string(),
  /** `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`. */
  group: z.string(),
  change: ChangeSchema,
  /** As package.json has it: a range, `catalog:` or `workspace:*`. */
  before: z.string().nullable(),
  after: z.string().nullable(),
  /** What a `catalog:` entry stands for on each side, from pnpm-workspace.yaml. */
  catalogBefore: z.string().nullable(),
  catalogAfter: z.string().nullable(),
  /** Another project of this repository. */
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

/** A name the package reads from its environment (a binding, a secret, a variable), added or taken away. */
export const EnvironmentChangeSchema = z.object({
  name: z.string(),
  change: z.enum(['added', 'removed']),
  path: z.string(),
  line: z.int().positive(),
  /** How it is declared, when the line says: `secret`, `text`, `r2`, `kv`… */
  kind: z.string().nullable()
});
export type EnvironmentChange = z.output<typeof EnvironmentChangeSchema>;

// Operations.

export const OperationGuideSchema = z.object({
  /** `operationId@version`, as the contract checks name it. */
  key: z.string(),
  id: z.string(),
  version: z.int(),
  change: ChangeSchema,
  method: z.string(),
  path: z.string(),
  summary: z.string().nullable(),
  /** The release whose snapshot froze this version, such as `v1.0.0`; null while it has not been released. */
  released: z.string().nullable(),
  before: OperationDocSchema.nullable(),
  after: OperationDocSchema.nullable(),
  /** How an SDK client is asked for it: `organisations.chatCommands.create.v2`. */
  sdk: z.string(),
  /** The CLI's command for it, word by word, after the program's name. */
  cli: z.array(z.string()),
  /** The route that serves it, by its id in the routes stage; null when the route's code did not change. */
  route: z.string().nullable(),
  /** Where the route is declared at the head, changed or not. */
  declared: z.object({ path: z.string(), line: z.int().positive() }).nullable(),
  /** Every call of it in the workspace's own code, at the head; at the merge base, for one removed. */
  usedBy: z.array(UsageSchema)
});
export type OperationGuide = z.output<typeof OperationGuideSchema>;

// Public API of a library.

export const ExportGuideSchema = z.object({
  name: z.string(),
  /** `function`, `const`, `class`, `type`, `interface`… */
  kind: z.string(),
  change: ChangeSchema,
  /** The subpath it is exported at: `.` or `./server`. */
  entry: z.string(),
  path: z.string(),
  lines: LinesSchema,
  /** Its declaration's first lines, as written. */
  signature: z.string(),
  usedBy: z.array(UsageSchema)
});
export type ExportGuide = z.output<typeof ExportGuideSchema>;

// Routes and middleware.

/** One thing a request passes through on its way to a route's handler. */
export const RouteStepSchema = z.object({
  /** As written: `requireDevice`, `validator('json', UseSchema)`. */
  label: z.string(),
  /** At both sides, only at the head, or only at the merge base. */
  status: z.enum(['same', 'added', 'removed'])
});
export type RouteStep = z.output<typeof RouteStepSchema>;

export const RouteGuideSchema = z.object({
  id: z.string(),
  method: z.string(),
  /** As it is served, when its operation says; else as the route file declares it. */
  path: z.string(),
  operation: z.string().nullable(),
  change: ChangeSchema,
  file: z.string(),
  /** The whole route, from its method call to the end of its handler, at the head. */
  lines: LinesSchema,
  steps: z.array(RouteStepSchema),
  /** The handler's diffed call tree, when the calls report drew one. */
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
  /** `primary key`, `foreign key`, `check`, `unique`, `index` or `policy`. */
  kind: z.string(),
  name: z.string(),
  change: ChangeSchema,
  /** What it says: its columns, what it references, its expression. */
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
  /** `create table`, `alter table`, `delete`… */
  kind: z.string(),
  line: z.int().positive(),
  /** The statement, shortened to a line. */
  text: z.string(),
  /** Worth a look: it changes or deletes rows, or drops something. */
  flag: z.enum(['data', 'destructive']).nullable()
});
export type Statement = z.output<typeof StatementSchema>;

export const MigrationGuideSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** What wrote it, when it names a generator in its first line. */
  generator: z.string().nullable(),
  tables: z.array(TableChangeSchema),
  statements: z.array(StatementSchema),
  /**
   * For a migration that is written whole each time (access policies): the migration it replaces, and how the two
   * differ, as a patch.
   */
  against: z.object({ path: z.string(), patch: z.string(), additions: z.int(), deletions: z.int() }).nullable()
});
export type MigrationGuide = z.output<typeof MigrationGuideSchema>;

// Screens.

/** A screenshot of a screen in one generated world (apps/studio/scenarios), at the head: no merge base to compare. */
export const ScreenShotSchema = z.object({
  scenario: z.string(),
  theme: z.string(),
  viewport: z.string(),
  /** The image, under the guide's run: `screens/shots/…png`. */
  file: z.string(),
  /** What went wrong on the page, in words. */
  issues: z.array(z.string())
});
export type ScreenShot = z.output<typeof ScreenShotSchema>;

export const ScreenGuideSchema = z.object({
  /** The URL it is at: `/organisations/:organisationId/chat-commands`. */
  path: z.string(),
  file: z.string(),
  /** A new route, a route whose module changed, or one taken away. */
  change: ChangeSchema,
  /** The layouts around it, outermost first, by their modules. */
  layouts: z.array(z.string()),
  /** The operations its module and what it renders ask for. */
  calls: z.array(OperationCallSchema),
  /** Its screenshots, when they were taken (`pnpm signoff guide`, unless `--no-screens`). */
  shots: z.array(ScreenShotSchema).default([])
});
export type ScreenGuide = z.output<typeof ScreenGuideSchema>;

// Stages.

const stageBase = {
  id: z.string(),
  title: z.string(),
  /** What the stage is, and what to read it for. */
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
  /** The SDK and CLI files generated from the document, folded at the end of the stage. */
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

/** A stage that is its files and nothing more: services, components, runtimes, tests, docs. */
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
  /** The project's name, as its package.json has it; `Repository` for what is in no project. */
  name: z.string(),
  dir: z.string(),
  description: z.string().nullable(),
  /** What kind of project it is laid out as. */
  layout: z.enum(['api', 'web', 'library', 'repository']),
  /** The other pages of this pull request whose projects it depends on, to read first. */
  dependsOn: z.array(z.string()),
  stages: z.array(StageSchema)
});
export type GuidePage = z.output<typeof GuidePageSchema>;

export const GuideReportSchema = z.object({
  sha: z.string(),
  /** The merge base it was diffed against. */
  base: z.string(),
  /** In reading order: a project after the projects it depends on. */
  pages: z.array(GuidePageSchema)
});
export type GuideReport = z.output<typeof GuideReportSchema>;

// Notes.

/** What an agent says of one thing in the guide: a line on what it is, and what a reviewer might check. */
export const NoteSchema = z.object({
  says: z.string(),
  checks: z.array(z.string())
});
export type Note = z.output<typeof NoteSchema>;

export const PageNotesSchema = z.object({
  /** The page in a few sentences: what changed in this project, and why. */
  summary: z.string(),
  /** By stage id. */
  stages: z.record(z.string(), z.string()),
  /** By what they are of: a file's path, `operation:<key>`, `route:<id>`, `migration:<name>`. */
  items: z.record(z.string(), NoteSchema)
});
export type PageNotes = z.output<typeof PageNotesSchema>;

/**
 * An agent's notes on a guide: read beside it, marked as an agent's, and never needed to read the guide. A note for
 * anything the guide doesn't have is dropped when the notes are read.
 */
export const GuideNotesSchema = z.object({
  sha: z.string(),
  /** What wrote them. */
  by: z.string(),
  pages: z.record(z.string(), PageNotesSchema)
});
export type GuideNotes = z.output<typeof GuideNotesSchema>;
