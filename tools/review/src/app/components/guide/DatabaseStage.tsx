import type {
  ColumnChange,
  DatabaseStage as DatabaseStageData,
  GuideFile,
  MigrationGuide,
  Statement,
  TableChange
} from '@conservationtv/runner/guide';
import { cn } from '@conservationtv/ui/lib/utils';
import { getSingularPatch } from '@pierre/diffs';
import { FileDiff } from '@pierre/diffs/react';
import { WarningIcon } from '@phosphor-icons/react';
import type { FC } from 'react';
import { anchors, jump, noteOn, useGuide } from '../../guide/reading.ts';
import { theme } from '../../highlighting.ts';
import { FileBlock, FileGroups } from './FileBlock.tsx';
import { AgentNote, ChangeBadge } from './parts.tsx';

// A page's database stage: each migration in the order it runs, then the schema the code declares, which they were
// generated from. A migration is drawn as what it does: the tables it creates or alters, column by column, from the snapshot Drizzle wrote beside
// it; the statements that touch rows or drop something, called out; and, for the access policies, which are written
// whole every time, only what differs from the ones they replace.

interface ColumnRowProps {
  column: ColumnChange;
}

/** A column as a migration leaves it: its type, whether it may be null, its default, and what an altered one was. */
const ColumnRow: FC<ColumnRowProps> = ({ column }) => {
  // A dropped or altered column says only its name: the snapshot keeps what a column is only where it is created.
  const nullability = column.notNull ? 'not null' : 'nullable';
  return (
    <tr className={`guide-column-${column.change}`}>
      <td>
        <code>{column.name}</code>
      </td>
      <td>
        <code className="text-muted-foreground">{column.type}</code>
      </td>
      <td>{column.type ? nullability : ''}</td>
      <td>{column.default ? <code>default {column.default}</code> : null}</td>
      <td>{column.was ? <span className="text-(--warning)">{column.was}</span> : null}</td>
    </tr>
  );
};

interface TableCardProps {
  table: TableChange;
}

/** A table a migration touches: its columns and constraints as they change, and the changed code that names it. */
const TableCard: FC<TableCardProps> = ({ table }) => (
  <div className="guide-table">
    <div className="guide-table-head">
      <code className="guide-table-name">{table.table}</code>
      <ChangeBadge change={table.change}>{table.change === 'added' ? 'New table' : undefined}</ChangeBadge>
    </div>
    {table.columns.length ? (
      <table className="guide-columns">
        <tbody>
          {table.columns.map(column => (
            <ColumnRow key={column.name} column={column} />
          ))}
        </tbody>
      </table>
    ) : null}
    {table.constraints.length ? (
      <ul className="guide-constraints">
        {table.constraints.map(constraint => (
          <li key={`${constraint.kind}:${constraint.name}`} title={constraint.name}>
            <span
              className={cn(
                'guide-constraint-kind',
                constraint.change !== 'added' && `guide-badge-${constraint.change}`
              )}
            >
              {constraint.change === 'added' ? '' : `${constraint.change} `}
              {constraint.kind}
            </span>
            <code>{constraint.detail}</code>
          </li>
        ))}
      </ul>
    ) : null}
    {table.usedBy.length ? (
      <p className="guide-table-users">
        Named by{' '}
        {table.usedBy.map(user => (
          <button
            key={`${user.path}:${user.line}`}
            type="button"
            className="guide-user guide-user-link"
            title={`${user.path}:${user.line}`}
            onClick={() => jump(anchors.file(user.path))}
          >
            {user.label}
          </button>
        ))}
      </p>
    ) : null}
  </div>
);

interface FlaggedProps {
  statements: readonly Statement[];
}

/** The statements of a migration that change or delete rows, or drop something: what a schema diff doesn't show. */
const Flagged: FC<FlaggedProps> = ({ statements }) => {
  const flagged = statements.filter(statement => statement.flag !== null);
  if (!flagged.length) return null;
  return (
    <ul className="guide-flagged">
      {flagged.map(statement => (
        <li key={statement.line}>
          <WarningIcon weight="fill" className="mt-0.5 size-3.5 shrink-0" />
          <div>
            <strong>
              {statement.kind.charAt(0).toUpperCase()}
              {statement.kind.slice(1)}
              {statement.flag === 'destructive' ? ', which cannot be undone' : ''}
            </strong>{' '}
            <span className="text-muted-foreground">line {statement.line}</span>
            <code className="guide-flagged-sql">{statement.text}</code>
          </div>
        </li>
      ))}
    </ul>
  );
};

/** What a migration does, counted: `3 tables · 5 foreign keys · 1 index`. */
function tally(migration: MigrationGuide): string {
  const kinds = migration.tables.flatMap(table => table.constraints.map(constraint => constraint.kind));
  const counts = Map.groupBy(kinds, kind => kind);
  const created = migration.tables.filter(table => table.change === 'added').length;
  const altered = migration.tables.length - created;
  const parts = [
    created ? `${created} new table${created === 1 ? '' : 's'}` : null,
    altered ? `${altered} altered` : null,
    ...[...counts].map(([kind, each]) =>
      `${each.length} ${kind}${each.length === 1 ? '' : 's'}`.replace('indexs', 'indexes')
    )
  ];
  return parts.filter(part => part !== null).join(' · ');
}

interface AgainstProps {
  migration: MigrationGuide;
}

/** A migration written whole each time, as only what differs from the one it replaces. */
const Against: FC<AgainstProps> = ({ migration }) => {
  const { against } = migration;
  if (!against) return null;
  const previous = against.path.split('/').at(-2) ?? against.path;
  if (!against.patch) {
    return <p className="guide-against-note">Identical to {previous}, the migration it replaces.</p>;
  }
  const header = `diff --git a/${against.path} b/${migration.path}\n--- a/${against.path}\n+++ b/${migration.path}\n`;
  const diff = getSingularPatch(`${header}${against.patch}\n`);
  diff.cacheKey = `${migration.path}:against:${against.path}`;
  return (
    <div className="guide-against">
      <p className="guide-against-note">
        {migration.generator ?? 'Its generator'} writes every policy afresh each time, so all of it is new to Git.
        Against <code>{previous}</code>, which it replaces, only this differs:{' '}
        <span className="additions">+{against.additions}</span> <span className="deletions">−{against.deletions}</span>
      </p>
      <FileDiff
        fileDiff={diff}
        options={{ theme, diffStyle: 'unified', disableFileHeader: true, overflow: 'scroll' }}
      />
    </div>
  );
};

interface MigrationCardProps {
  migration: MigrationGuide;
  /** Its own files: the SQL, and the snapshot beside it. */
  files: readonly GuideFile[];
}

/** One migration: what it does to the schema and to rows, then its SQL to read and its snapshot folded. */
const MigrationCard: FC<MigrationCardProps> = ({ migration, files }) => {
  const reading = useGuide();
  const [stamp, ...name] = migration.name.split('_');
  return (
    <article id={anchors.migration(migration.name)} className="guide-migration">
      <header className="guide-migration-head">
        <h4>
          {name.join(' ').replace(/^./, letter => letter.toUpperCase())} <code>{stamp}</code>
        </h4>
        <span className="text-muted-foreground">
          {tally(migration) || (migration.generator ? `written by ${migration.generator}` : '')}
        </span>
      </header>
      <AgentNote note={noteOn(reading, `migration:${migration.name}`)} />
      <Flagged statements={migration.statements} />
      {migration.tables.length ? (
        <div className="guide-tables">
          {migration.tables.map(table => (
            <TableCard key={table.table} table={table} />
          ))}
        </div>
      ) : null}
      <Against migration={migration} />
      {files.map(file => (
        <FileBlock key={file.path} file={file} />
      ))}
    </article>
  );
};

interface DatabaseStageProps {
  stage: DatabaseStageData;
}

export const DatabaseStage: FC<DatabaseStageProps> = ({ stage }) => {
  const inMigration = (file: GuideFile) =>
    stage.migrations.find(migration => file.path.includes(`/${migration.name}/`));
  const schema = stage.files.filter(file => !inMigration(file));
  return (
    <>
      {stage.migrations.map(migration => (
        <MigrationCard
          key={migration.name}
          migration={migration}
          files={stage.files.filter(file => inMigration(file) === migration)}
        />
      ))}
      {schema.length ? (
        <section className="guide-migration">
          <header className="guide-migration-head">
            <h4>The schema they were generated from</h4>
          </header>
          <FileGroups files={schema} />
        </section>
      ) : null}
    </>
  );
};
