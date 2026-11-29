import type { CallsReport, ChangedUnit } from './calls.ts';
import type { GuideFile, GuidePage, GuideReport, GuideUnit, Stage, TableChange, User } from './guide.ts';
import { openCheckout, type ChangedFile, type Checkout } from './guide/checkout.ts';
import { declaredTables, migrationGuides } from './guide/database.ts';
import { exportGuides } from './guide/exports.ts';
import {
  apisOf,
  asOperationCall,
  operationCalls,
  operationGuides,
  type Api,
  type FoundCall,
  type Served
} from './guide/operations.ts';
import {
  catalogChanges,
  catalogsOf,
  dependencyChanges,
  environmentChanges,
  scriptChanges,
  type Catalogs
} from './guide/packages.ts';
import {
  groupOf,
  manifestOf,
  projectOf,
  projectsOf,
  repository,
  stageOf,
  stagesOf,
  workspaceDependencies,
  type Project,
  type StageDefinition
} from './guide/projects.ts';
import { declarationsOf, declaredRoutes, mountsOf, routeGuides, servedPath } from './guide/routes.ts';
import { screenGuides } from './guide/screens.ts';
import { callsReport } from './report-calls.ts';

// The guide report: every changed file put in one stage of one page (src/guide/projects.ts), each stage filled in
// with what can be worked out about it from the checkout, and the pages put in the order their projects depend on
// each other. Nothing here is written by hand or by a model: the same commit always makes the same guide.

/** Everything the stages are built from, read once. */
interface Reading {
  checkout: Checkout;
  projects: readonly Project[];
  apis: readonly Api[];
  catalogs: Catalogs;
  report: CallsReport;
  /** Every call of an API operation in the workspace, by the file it is in. */
  calls: ReadonlyMap<string, readonly FoundCall[]>;
  /** What uses each changed unit, by the unit's id. */
  usedBy: ReadonlyMap<string, readonly User[]>;
  /** How many calls from where its page is entered each changed unit is, by its id. */
  depths: ReadonlyMap<string, number>;
}

/** A page being put together: its project, and its changed files by the stage each is read in. */
interface Draft {
  project: Project;
  files: Map<string, ChangedFile[]>;
  /** Files generated from this project's API document, in the projects generated from it. */
  generated: ChangedFile[];
}

/** Sorts each changed file into the page and stage it is read in. */
function draftsOf(checkout: Checkout, projects: readonly Project[]): Draft[] {
  const drafts = new Map<string, Draft>();
  const draftOf = (project: Project): Draft => {
    const draft = drafts.get(project.id) ?? { project, files: new Map<string, ChangedFile[]>(), generated: [] };
    drafts.set(project.id, draft);
    return draft;
  };
  for (const file of checkout.changed) {
    // Generated output is read with what it was generated from: an SDK's and a CLI's with their API's operations.
    const project = projectOf(projects, file.path);
    const api = projects.find(other => other.dir === project.generatedFrom);
    if (api && file.category === 'generated') {
      draftOf(api).generated.push(file);
      continue;
    }
    const draft = draftOf(project);
    const stage = stageOf(project, file);
    draft.files.set(stage, [...(draft.files.get(stage) ?? []), file]);
  }
  return [...drafts.values()];
}

/** How a changed unit reads where something says it is used by it: a route by what it serves, else its name. */
function labelsOf(reading: Pick<Reading, 'checkout' | 'projects' | 'report'>): Map<string, string> {
  const labels = new Map<string, string>();
  const byFile = Map.groupBy(reading.report.units, unit => unit.path);
  for (const [file, units] of byFile) {
    // A unit within a route's lines, in an API's file, reads as that route; any other reads by its own name.
    const project = projectOf(reading.projects, file);
    const routes = project.layout === 'api' ? declaredRoutes(`head:${file}`, file, reading.checkout.head(file)) : [];
    const mounts = routes.length ? mountsOf(reading.checkout, project) : new Map<string, string>();
    for (const unit of units) {
      const route = routes.find(each => unit.line >= each.lines.start && unit.line <= each.lines.end);
      labels.set(unit.id, route ? `${route.method} ${servedPath(mounts, route)}` : unit.name);
    }
  }
  return labels;
}

/** What uses each changed unit: changed units (to link to), then unchanged code, by the unit's id. */
function usersOf(reading: Pick<Reading, 'checkout' | 'projects' | 'report'>): Map<string, User[]> {
  const labels = labelsOf(reading);
  const units = new Map(reading.report.units.map(unit => [unit.id, unit]));
  const callers = new Map(reading.report.callers.map(caller => [caller.id, caller]));
  const users = new Map<string, User[]>();
  for (const call of reading.report.calls) {
    // What calls is a changed unit, which the user links to, or unchanged code; a call from neither is left out.
    const unit = units.get(call.from);
    const from = unit ?? callers.get(call.from);
    if (!from) continue;
    const user: User = {
      label: labels.get(from.id) ?? from.name,
      path: from.path,
      line: call.sites[0]?.line ?? from.line,
      unit: unit ? unit.id : null
    };
    users.set(call.to, [...(users.get(call.to) ?? []), user]);
  }
  for (const list of users.values()) list.sort((a, b) => Number(b.unit !== null) - Number(a.unit !== null));
  return users;
}

/** How many calls each changed unit is from the units nothing changed uses, where a page's reading starts. */
function depthsOf(report: CallsReport): Map<string, number> {
  const ids = new Set(report.units.map(unit => unit.id));
  const uses = Map.groupBy(
    report.calls.filter(call => ids.has(call.from)),
    call => call.from
  );
  const used = new Set(report.calls.filter(call => ids.has(call.from)).map(call => call.to));
  const depths = new Map<string, number>();
  let frontier = report.units.filter(unit => !used.has(unit.id)).map(unit => unit.id);
  for (let depth = 0; frontier.length; depth += 1) {
    // Breadth first: each unit keeps the first, shortest, depth it is reached at.
    const next: string[] = [];
    for (const id of frontier) {
      if (depths.has(id)) continue;
      depths.set(id, depth);
      next.push(...(uses.get(id) ?? []).map(call => call.to));
    }
    frontier = next;
  }
  return depths;
}

/** `import { a, b as c } from '../db/schema.ts'`: the names a file imports from its project's schema. */
const SCHEMA_IMPORT = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"][^'"]*\bdb\/[^'"]*['"]/g;

/**
 * The table bindings a file can mean when it says their names: those it imports from the schema, or all of them in a
 * schema file itself. A binding's name is often an ordinary word (`session`, `device`), so saying it is not enough.
 */
function bindingsIn(file: string, text: string, tables: ReadonlyMap<string, string>): Map<string, string> {
  if (/\/db\//.test(file)) return new Map(tables);
  const imported = [...text.matchAll(SCHEMA_IMPORT)].flatMap(([, names = '']) =>
    names.split(',').map(name => name.trim().split(/\s+as\s+/))
  );
  const bound = imported.flatMap(([original = '', local = original]): [string, string][] => {
    const table = tables.get(original.replace(/^type\s+/, ''));
    return table ? [[local, table]] : [];
  });
  return new Map(bound);
}

/** The tables a unit's lines name, by the bindings its file has them under. */
function tablesNamed(text: string, unit: ChangedUnit, tables: ReadonlyMap<string, string>): string[] {
  const body = text
    .split('\n')
    .slice(unit.lines.start - 1, unit.lines.end)
    .join('\n');
  const named = [...tables].filter(([binding]) => new RegExp(`\\b${binding}\\b`).test(body));
  return [...new Set(named.map(([, table]) => table))];
}

/** A changed file as its stage shows it: its units, each with what uses it, the tables it names and what it calls. */
function guideFile(reading: Reading, project: Project, file: ChangedFile, tables: ReadonlyMap<string, string>) {
  const text = reading.checkout.head(file.path) ?? '';
  const bindings = bindingsIn(file.path, text, tables);
  const found = reading.calls.get(file.path) ?? [];
  const inUnits = new Set<FoundCall>();
  const units = reading.report.units
    .filter(unit => unit.path === file.path)
    .map((unit): GuideUnit => {
      const calls = found.filter(call => call.line >= unit.lines.start && call.line <= unit.lines.end);
      for (const call of calls) inUnits.add(call);
      return {
        id: unit.id,
        name: unit.name,
        kind: unit.kind,
        line: unit.line,
        lines: unit.lines,
        status: unit.status,
        usedBy: [...(reading.usedBy.get(unit.id) ?? [])],
        tables: tablesNamed(text, unit, bindings),
        calls: calls.map(asOperationCall)
      };
    });
  const guide: GuideFile = {
    path: file.path,
    previousPath: file.previousPath,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    category: file.category,
    generator: file.generator,
    group: groupOf(project, file.path),
    folded: file.category !== 'source' && file.category !== 'migration',
    units,
    calls: found.filter(call => !inUnits.has(call)).map(asOperationCall)
  };
  return guide;
}

/** How near where the page is entered a file is: its nearest unit's depth; far, for a file with none. */
function fileDepth(reading: Reading, file: GuideFile): number {
  const depths = file.units.map(unit => reading.depths.get(unit.id) ?? Number.MAX_SAFE_INTEGER);
  return depths.length ? Math.min(...depths) : Number.MAX_SAFE_INTEGER;
}

/** A stage's files in reading order: groups by their nearest file, then each group's files nearest first. */
function ordered(reading: Reading, files: readonly GuideFile[]): GuideFile[] {
  const depth = new Map(files.map(file => [file.path, fileDepth(reading, file)]));
  const nearest = new Map<string, number>();
  for (const file of files) {
    nearest.set(file.group, Math.min(nearest.get(file.group) ?? Number.MAX_SAFE_INTEGER, depth.get(file.path) ?? 0));
  }
  const lead = (file: GuideFile) => (/\/(?:runtime|index)\.tsx?$/.test(file.path) ? 0 : 1);
  return files.toSorted(
    // Groups by their nearest file, then by name; within a group its runtime or index first, then nearest first.
    (a, b) =>
      (nearest.get(a.group) ?? 0) - (nearest.get(b.group) ?? 0) ||
      a.group.localeCompare(b.group) ||
      lead(a) - lead(b) ||
      (depth.get(a.path) ?? 0) - (depth.get(b.path) ?? 0) ||
      a.path.localeCompare(b.path)
  );
}

/** What a stage is built from: its page's project, its definition, and its files as the page shows them. */
interface StageInput {
  reading: Reading;
  draft: Draft;
  definition: StageDefinition;
  files: GuideFile[];
  changed: readonly ChangedFile[];
  tables: ReadonlyMap<string, string>;
}

function base(input: StageInput): Pick<Stage, 'id' | 'title' | 'blurb' | 'files'> {
  const { id, title, blurb } = input.definition;
  return { id, title, blurb, files: input.files };
}

function packagesStage(input: StageInput): Stage {
  const { reading, draft } = input;
  const own = dependencyChanges(reading.checkout, draft.project, reading.catalogs);
  const shared = draft.project === repository ? catalogChanges(reading.catalogs) : [];
  return {
    ...base(input),
    kind: 'packages',
    dependencies: [...shared, ...own],
    scripts: scriptChanges(reading.checkout, draft.project),
    environment: environmentChanges(reading.checkout, input.changed)
  };
}

function operationsStage(input: StageInput): Stage {
  const { reading, draft } = input;
  const api = reading.apis.find(each => each.project === draft.project);
  const declared = declarationsOf(reading.checkout, draft.project);
  const routeFiles = new Set((draft.files.get('routes') ?? []).map(file => file.path));
  const served = (operation: string): Served => {
    const route = declared.get(operation);
    if (!route) return { route: null, declared: null };
    return {
      route: routeFiles.has(route.file) ? `${route.file}#${operation}` : null,
      declared: { path: route.file, line: route.lines.start }
    };
  };
  const calls = [...reading.calls.values()].flat();
  const context = { checkout: reading.checkout, projects: reading.projects, calls, served };
  return {
    ...base(input),
    kind: 'operations',
    operations: api ? operationGuides({ ...context, api }) : [],
    generated: draft.generated
      .map(file => guideFile(reading, draft.project, file, input.tables))
      .toSorted((a, b) => a.path.localeCompare(b.path))
  };
}

function routesStage(input: StageInput): Stage {
  const { reading, draft } = input;
  const context = {
    checkout: reading.checkout,
    mounts: mountsOf(reading.checkout, draft.project),
    trees: reading.report.trees,
    units: reading.report.units
  };
  const routes = routeGuides(
    context,
    input.files.map(file => file.path)
  );
  return { ...base(input), kind: 'routes', routes };
}

/**
 * A page's stages with each operation linked to its route only where the routes stage shows that route: one in a
 * changed file whose own lines didn't change isn't drawn there, so the operation says where it is declared instead.
 */
function linkedRoutes(stages: readonly Stage[]): Stage[] {
  const shown = new Set(stages.flatMap(stage => (stage.kind === 'routes' ? stage.routes.map(route => route.id) : [])));
  return stages.map(stage => {
    if (stage.kind !== 'operations') return stage;
    const operations = stage.operations.map(operation =>
      operation.route && !shown.has(operation.route) ? { ...operation, route: null } : operation
    );
    return { ...stage, operations };
  });
}

/** The changed units of a page that name a table, as what uses it. */
function tableUsers(files: readonly GuideFile[], table: string): User[] {
  // The schema's own files only declare the table: what uses it is elsewhere.
  const users = files.filter(file => !/\/db\//.test(file.path));
  return users.flatMap(file =>
    file.units
      .filter(unit => unit.tables.includes(table))
      .map(unit => ({ label: unit.name, path: file.path, line: unit.line, unit: unit.id }))
  );
}

function databaseStage(input: StageInput, pageFiles: readonly GuideFile[]): Stage {
  const migrations = migrationGuides(input.reading.checkout, input.changed).map(migration => ({
    ...migration,
    tables: migration.tables.map((table): TableChange => ({ ...table, usedBy: tableUsers(pageFiles, table.table) }))
  }));
  return { ...base(input), kind: 'database', migrations };
}

function screensStage(input: StageInput): Stage {
  const { reading, draft } = input;
  const screens = screenGuides({ checkout: reading.checkout, project: draft.project, calls: reading.calls });
  return { ...base(input), kind: 'screens', screens };
}

function exportsStage(input: StageInput): Stage {
  const { reading, draft } = input;
  const before = manifestOf(reading.checkout.before(`${draft.project.dir}/package.json`));
  const context = { checkout: reading.checkout, projects: reading.projects, project: draft.project };
  return { ...base(input), kind: 'exports', exports: exportGuides(context, before) };
}

/** Whether a stage has anything to show: files, or something worked out about them. */
function hasContent(stage: Stage): boolean {
  if (stage.files.length) return true;
  if (stage.kind === 'packages') return stage.dependencies.length + stage.scripts.length + stage.environment.length > 0;
  if (stage.kind === 'operations') return stage.operations.length + stage.generated.length > 0;
  if (stage.kind === 'exports') return stage.exports.length > 0;
  return false;
}

/** The stages always kept, so a page says that nothing changed in them: what a reviewer would otherwise go and check. */
const ALWAYS = new Set(['packages', 'operations', 'exports']);

/** A page: its project's stages in reading order, each with its files and what was worked out about them. */
function pageOf(reading: Reading, draft: Draft, pages: ReadonlyMap<string, string>): GuidePage {
  const { project } = draft;
  const tables = project.layout === 'api' ? declaredTables(reading.checkout, project.dir) : new Map<string, string>();
  const definitions = stagesOf(project);
  const filesBy = new Map(
    definitions.map(definition => {
      const changed = draft.files.get(definition.id) ?? [];
      const files = changed.map(file => guideFile(reading, project, file, tables));
      return [definition.id, ordered(reading, files)];
    })
  );
  const pageFiles = [...filesBy.values()].flat();
  const stages = definitions.map((definition): Stage => {
    // Every kind of stage is built from the same input; one with nothing more worked out about it is plain code.
    const input: StageInput = {
      reading,
      draft,
      definition,
      files: filesBy.get(definition.id) ?? [],
      changed: draft.files.get(definition.id) ?? [],
      tables
    };
    if (definition.kind === 'packages') return packagesStage(input);
    if (definition.kind === 'operations') return operationsStage(input);
    if (definition.kind === 'routes') return routesStage(input);
    if (definition.kind === 'database') return databaseStage(input, pageFiles);
    if (definition.kind === 'screens') return screensStage(input);
    if (definition.kind === 'exports') return exportsStage(input);
    return { ...base(input), kind: 'code' };
  });
  const linked = linkedRoutes(stages);
  const depended = workspaceDependencies(project.manifest, new Set(pages.keys()));
  const stored = reading.checkout.files.some(file => file.startsWith(`${project.dir}/drizzle/`));
  return {
    id: project.id,
    name: project.name,
    dir: project.dir,
    description: project.manifest.description ?? null,
    layout: project.layout,
    dependsOn: [...new Set(depended.map(name => pages.get(name) ?? ''))].filter(id => id && id !== project.id),
    stages: linked.filter(stage => hasContent(stage) || ALWAYS.has(stage.id) || (stage.id === 'database' && stored))
  };
}

const layoutOrder = { library: 0, api: 1, web: 2, repository: 3 } satisfies Record<GuidePage['layout'], number>;

/** Pages in reading order: each after the pages it depends on; then libraries, APIs, apps, and the repository last. */
function inReadingOrder(pages: readonly GuidePage[]): GuidePage[] {
  const byId = new Map(pages.map(page => [page.id, page]));
  const placed = new Set<string>();
  const order: GuidePage[] = [];
  const place = (page: GuidePage, trail: readonly string[]) => {
    // Depth first, so a page's dependencies are placed before it; a page already on the trail is a cycle, left be.
    if (placed.has(page.id) || trail.includes(page.id)) return;
    for (const id of page.dependsOn) {
      const dependency = byId.get(id);
      if (dependency) place(dependency, [...trail, page.id]);
    }
    placed.add(page.id);
    order.push(page);
  };
  const sorted = pages.toSorted((a, b) => layoutOrder[a.layout] - layoutOrder[b.layout] || a.dir.localeCompare(b.dir));
  for (const page of sorted.filter(each => each.layout !== 'repository')) place(page, []);
  return [...order, ...sorted.filter(page => page.layout === 'repository')];
}

/** The project names a page stands for: its own, and those of the projects generated from it. */
function pageNames(drafts: readonly Draft[], projects: readonly Project[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const { project } of drafts) {
    names.set(project.name, project.id);
    for (const other of projects) if (other.generatedFrom === project.dir) names.set(other.name, project.id);
  }
  return names;
}

/** The guide of the checked-out commit against `base`, the pull request's merge base. */
export async function guideReport(root: string, sha: string, base: string, calls?: CallsReport): Promise<GuideReport> {
  const checkout = openCheckout(root, base);
  const projects = projectsOf(checkout);
  const apis = apisOf(checkout, projects);
  const report = calls ?? (await callsReport(root, sha, base));
  const found = operationCalls(checkout, projects, apis);
  const partial = { checkout, projects, report };
  const reading: Reading = {
    ...partial,
    apis,
    catalogs: catalogsOf(checkout),
    calls: Map.groupBy(found, call => call.path),
    usedBy: usersOf(partial),
    depths: depthsOf(report)
  };
  const drafts = draftsOf(checkout, projects);
  const names = pageNames(drafts, projects);
  return { sha, base, pages: inReadingOrder(drafts.map(draft => pageOf(reading, draft, names))) };
}
