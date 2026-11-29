import { z } from 'zod';
import type { Change, ColumnChange, ConstraintChange, MigrationGuide, Statement, TableChange } from '../guide.ts';
import { git } from '../workspace.ts';
import type { ChangedFile, Checkout } from './checkout.ts';

// A page's database stage: each migration the pull request adds, in the order they run. What a migration does to the
// schema is read from the snapshot Drizzle writes beside it (its `deltas`: each table, column and constraint it
// creates, alters or drops); what it does to rows is read from its SQL, statement by statement, with those that change
// or delete rows, or drop something, marked. A migration that is written whole each time (the access policies) is
// diffed against the one it replaces, so only what differs is read.

const MIGRATION = /\/drizzle\/([^/]+)\/migration\.sql$/;

const RowSchema = z.looseObject({
  entityType: z.string(),
  name: z.string().optional(),
  table: z.string().optional()
});
type Row = z.output<typeof RowSchema>;

const DeltaSchema = z.object({
  op: z.string(),
  /** What is created. */
  row: RowSchema.optional(),
  /** What is altered or dropped: its kind, then its schema, table and name as a JSON list. */
  key: z.string().optional(),
  set: z.record(z.string(), z.json()).optional()
});
type Delta = z.output<typeof DeltaSchema>;

const SnapshotSchema = z.object({ deltas: z.array(DeltaSchema).catch([]) });
type Snapshot = z.output<typeof SnapshotSchema>;

const ColumnSchema = z.object({
  name: z.string(),
  type: z.string(),
  notNull: z.boolean().catch(false),
  default: z.string().nullable().catch(null)
});
type Column = z.output<typeof ColumnSchema>;

/** The schema, table and name a delta's key holds, as its JSON list. */
const NamesSchema = z.array(z.string());
type Names = z.output<typeof NamesSchema>;

const ops = new Map<string, Change>([
  ['create', 'added'],
  ['alter', 'changed'],
  ['drop', 'removed']
]);

/** What a delta is of: its kind of thing, the table it is on, and its own name. */
interface Target {
  kind: string;
  table: string;
  name: string;
}

/** The target a created row is: a table is on itself, anything else on the table its row names. */
function createdTarget(row: Row): Target {
  const { entityType, table, name = '' } = row;
  return { kind: entityType, table: entityType === 'tables' ? name : (table ?? ''), name };
}

/** The target a key names: its kind, then where it is as a JSON list; null for a key that says no kind. */
function keyedTarget(key: string): Target | null {
  const [kind = '', path = '[]'] = key.split('\0');
  const parts: Names = NamesSchema.safeParse(JSON.parse(path)).data ?? [];
  // `[schema, table]` for a table, `[schema, table, name]` for anything on one.
  const table = parts[1] ?? '';
  return kind ? { kind, table, name: parts[2] ?? table } : null;
}

/** A delta's target: from the row it creates, or from the key of what it alters or drops. */
function targetOf(delta: Delta): Target | null {
  return delta.row ? createdTarget(delta.row) : keyedTarget(delta.key ?? '');
}

const constraintKinds = new Map([
  ['pks', 'primary key'],
  ['fks', 'foreign key'],
  ['checks', 'check'],
  ['uniques', 'unique'],
  ['indexes', 'index'],
  ['policies', 'policy']
]);

/** A name in a list a row holds: a plain string, or an index column by its `value`. */
const NamedSchema = z.union([z.string(), z.object({ value: z.string() }).transform(column => column.value)]);
type Named = z.output<typeof NamedSchema>;

/** A list of names a row holds under a key, as one line. */
function names(row: Row, key: string): string {
  const listed: Named[] = z.array(NamedSchema).catch([]).parse(row[key]);
  return listed.join(', ');
}

function text(row: Row, key: string): string {
  return z.string().catch('').parse(row[key]);
}

/** What a constraint says, by its kind: its columns, what it references, its expression. */
function constraintDetail(kind: string, row: Row): string {
  if (kind === 'fks') {
    const cascade = text(row, 'onDelete') === 'NO ACTION' ? '' : `, on delete ${text(row, 'onDelete').toLowerCase()}`;
    return `(${names(row, 'columns')}) → ${text(row, 'tableTo')}(${names(row, 'columnsTo')})${cascade}`;
  }
  if (kind === 'checks') return text(row, 'value');
  const where = text(row, 'where');
  return `(${names(row, 'columns')})${where ? ` where ${where}` : ''}`;
}

/** What an alter sets, in a line: `default: null`. */
function setting(delta: Delta): string {
  return Object.entries(delta.set ?? {})
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ');
}

/** A column a delta creates, alters or drops. Only a created one says what it is. */
function columnOf(delta: Delta, target: Target, change: Change): ColumnChange {
  const created = ColumnSchema.safeParse(delta.row);
  const column: Column | undefined = created.data;
  return {
    name: target.name,
    change,
    type: column?.type ?? '',
    notNull: column?.notNull ?? false,
    default: column?.default ?? null,
    was: change === 'changed' ? setting(delta) : null
  };
}

function constraintOf(delta: Delta, target: Target, change: Change): ConstraintChange {
  return {
    kind: constraintKinds.get(target.kind) ?? target.kind,
    name: target.name,
    change,
    detail: delta.row ? constraintDetail(target.kind, delta.row) : setting(delta)
  };
}

/** A snapshot's deltas as tables: each with what happened to it, its columns and its constraints. */
function tablesOf(snapshot: Snapshot): TableChange[] {
  const tables = new Map<string, TableChange>();
  for (const delta of snapshot.deltas) {
    // Each delta goes to its table, which is only altered unless a delta creates or drops the table itself.
    const target = targetOf(delta);
    const change = ops.get(delta.op);
    if (!target?.table || !change) continue;
    const table = tables.get(target.table) ?? {
      table: target.table,
      change: 'changed',
      columns: [],
      constraints: [],
      usedBy: []
    };
    tables.set(target.table, table);
    if (target.kind === 'tables') table.change = change;
    else if (target.kind === 'columns') table.columns.push(columnOf(delta, target, change));
    else table.constraints.push(constraintOf(delta, target, change));
  }
  return [...tables.values()];
}

/** What a statement's first words say it does, and whether that is worth a look. */
const statementKinds: [RegExp, string, Statement['flag']][] = [
  [/^create table/i, 'create table', null],
  [/^create (?:unique )?index/i, 'create index', null],
  [/^alter table[^;]*\bdrop column\b/i, 'drop column', 'destructive'],
  [/^alter table/i, 'alter table', null],
  [/^drop (?:table|schema|type|view)/i, 'drop', 'destructive'],
  [/^truncate/i, 'truncate', 'destructive'],
  [/^delete\b/i, 'delete rows', 'data'],
  [/^update\b/i, 'update rows', 'data'],
  [/^insert\b/i, 'insert rows', 'data']
];

/** A migration's statements, each at its line, without the comments above it. */
function statementsOf(sql: string): Statement[] {
  let line = 1;
  return sql.split('--> statement-breakpoint').flatMap((chunk): Statement[] => {
    // The chunk's own first line of SQL, past blank lines and comments; then on to the next chunk's line.
    const lines = chunk.split('\n');
    const offset = lines.findIndex(each => each.trim() && !each.trim().startsWith('--'));
    const at = line + Math.max(offset, 0);
    line += lines.length - 1;
    if (offset < 0) return [];
    const body = lines.slice(offset).join(' ').replace(/\s+/g, ' ').trim();
    const [, kind = body.split(' ', 2).join(' ').toLowerCase(), flag = null] =
      statementKinds.find(([pattern]) => pattern.test(body)) ?? [];
    return [{ kind, line: at, text: body.length > 220 ? `${body.slice(0, 219)}…` : body, flag }];
  });
}

/** The migration a whole-written one replaces: the latest of the same name before it, at the merge base. */
function replaced(checkout: Checkout, file: string, name: string): string | null {
  const folder = file.slice(0, file.indexOf(`/${name}/`));
  const suffix = name.replace(/^\d+_/, '');
  const earlier = git(checkout.root, ['ls-tree', '-r', '--name-only', checkout.base, '--', `${folder}/`])
    .split('\n')
    .filter(each => each.endsWith(`_${suffix}/migration.sql`));
  return earlier.toSorted().at(-1) ?? null;
}

/** How a migration differs from the one it replaces, as a patch without its file header. */
function against(checkout: Checkout, file: string, name: string): MigrationGuide['against'] {
  const previous = replaced(checkout, file, name);
  if (!previous) return null;
  const diff = git(checkout.root, ['diff', '--no-color', `${checkout.base}:${previous}`, `HEAD:${file}`]);
  const at = diff.indexOf('\n@@ ');
  const patch = at < 0 ? '' : diff.slice(at + 1).replace(/\n$/, '');
  const body = patch.split('\n').filter(line => !line.startsWith('@@'));
  return {
    path: previous,
    patch,
    additions: body.filter(line => line.startsWith('+')).length,
    deletions: body.filter(line => line.startsWith('-')).length
  };
}

/** One added migration: its schema changes, its statements, and what it replaces when it is written whole. */
function migrationOf(checkout: Checkout, file: ChangedFile): MigrationGuide {
  const name = file.path.match(MIGRATION)?.[1] ?? file.path;
  const sql = checkout.head(file.path) ?? '';
  const snapshot = checkout.head(file.path.replace(/migration\.sql$/, 'snapshot.json'));
  const parsed: Snapshot = SnapshotSchema.catch({ deltas: [] }).parse(snapshot ? JSON.parse(snapshot) : {});
  const whole = file.generator !== null && file.category === 'generated';
  return {
    name,
    path: file.path,
    generator: whole ? file.generator : null,
    tables: tablesOf(parsed),
    statements: whole ? [] : statementsOf(sql),
    against: whole ? against(checkout, file.path, name) : null
  };
}

/** The migrations among a stage's files that the pull request adds, in the order they run. */
export function migrationGuides(checkout: Checkout, files: readonly ChangedFile[]): MigrationGuide[] {
  return files
    .filter(file => MIGRATION.test(file.path) && file.status === 'added')
    .toSorted((a, b) => a.path.localeCompare(b.path))
    .map(file => migrationOf(checkout, file));
}

/** The tables a project's schema declares, by the name each is bound to in code: `pgTable('chat_command', …)`, wrapped or not. */
export function declaredTables(checkout: Checkout, dir: string): Map<string, string> {
  const tables = new Map<string, string>();
  const schemas = checkout.files.filter(file => file.startsWith(`${dir}/src/db/`) && file.endsWith('.ts'));
  for (const file of schemas) {
    // Each `const <binding> = …Table('<name>'` of the file, with or without a wrapper around the call.
    const declared = (checkout.head(file) ?? '').matchAll(
      /\bconst\s+(\w+)\s*=\s*(?:\w+\(\s*)?\w*[tT]able\(\s*['"](\w+)['"]/g
    );
    for (const [, binding = '', table = ''] of declared) tables.set(binding, table);
  }
  return tables;
}
