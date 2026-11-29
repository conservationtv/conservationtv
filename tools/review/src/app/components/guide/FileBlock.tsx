import type { GuideFile, GuideUnit, OperationCall, User } from '@conservationtv/runner/guide';
import { cn } from '@conservationtv/ui/lib/utils';
import type { DiffLineAnnotation, FileDiffMetadata, SelectedLineRange } from '@pierre/diffs';
import { FileDiff, type FileDiffOptions } from '@pierre/diffs/react';
import { ArrowBendDownRightIcon, DatabaseIcon, PlugsConnectedIcon } from '@phosphor-icons/react';
import { useRef, useState, type FC } from 'react';
import type { ReviewFile } from '../../../shared/review.ts';
import { fullDiff, isBinary, loadSides } from '../../diffs.ts';
import { fileEntry, type Entry } from '../../entries.ts';
import { anchors, jump, noteOn, pageHref, useGuide } from '../../guide/reading.ts';
import { theme } from '../../highlighting.ts';
import { lineTarget, type LineTarget, type Note } from '../../notes.ts';
import { useSession } from '../../session.ts';
import { unitTitle } from '../../topics.ts';
import { EntryHeader, type EntryState } from '../DiffList.tsx';
import { NoteView } from '../LineNotes.tsx';
import { Link } from '../Link.tsx';
import { AgentNote } from './parts.tsx';

// One changed file of a stage: its header, the functions the pull request changed in it (each with what uses it, the
// tables it names and the operations it calls), then its diff, with its threads on their lines. A file is shown once
// in the whole guide, so marking it viewed here is marking it viewed.

/** How many of a file's changed units are listed before the rest are asked for. */
const UNITS_SHOWN = 6;

interface OperationLinkProps {
  call: OperationCall;
}

/** An operation a unit asks a client for, linking to it where the pull request changes it. */
export const OperationLink: FC<OperationLinkProps> = ({ call }) => {
  const { review } = useGuide();
  const [id, version] = [call.operation.slice(0, call.operation.lastIndexOf('@')), call.operation.split('@').at(-1)];
  const label = (
    <>
      {id} <span className="text-muted-foreground">v{version}</span>
    </>
  );
  if (!call.changed) return <span className="guide-chip">{label}</span>;
  return (
    <Link
      to={pageHref(review.pull.number, call.page, anchors.operation(call.operation))}
      className="guide-chip guide-chip-link"
      title="Its contract changes in this pull request"
    >
      {label} ↗
    </Link>
  );
};

interface UserLinkProps {
  user: User;
}

/** Something that uses a unit: a changed unit links to the file it is read in; unchanged code says where it is. */
const UserLink: FC<UserLinkProps> = ({ user }) => {
  const label = unitTitle(user.label);
  if (user.unit === null) {
    return (
      <span className="guide-user" title={`${user.path}:${user.line}, unchanged`}>
        {label}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="guide-user guide-user-link"
      title={`${user.path}:${user.line}`}
      onClick={() => jump(anchors.file(user.path))}
    >
      {label}
    </button>
  );
};

interface UnitRowProps {
  unit: GuideUnit;
}

/** A changed unit: new or changed, what uses it, the tables it names, and the operations it calls. */
const UnitRow: FC<UnitRowProps> = ({ unit }) => {
  const users = unit.usedBy.slice(0, 4);
  const more = unit.usedBy.length - users.length;
  return (
    <li className="guide-unit">
      <span
        className={cn('guide-dot', unit.status === 'added' ? 'bg-(--success)' : 'bg-(--warning)')}
        title={unit.status === 'added' ? 'New' : 'Changed'}
      />
      <code className="guide-unit-name">{unitTitle(unit.name)}</code>
      <span className="guide-unit-facts">
        {users.length ? (
          <span className="guide-fact" title="Used by">
            <ArrowBendDownRightIcon className="size-3 shrink-0 -scale-x-100" />
            {users.map(user => (
              <UserLink key={`${user.path}:${user.line}:${user.label}`} user={user} />
            ))}
            {more > 0 ? <span className="text-muted-foreground">+{more}</span> : null}
          </span>
        ) : null}
        {unit.tables.length ? (
          <span className="guide-fact" title="Tables it names">
            <DatabaseIcon className="size-3 shrink-0" />
            {unit.tables.map(table => (
              <code key={table} className="guide-chip">
                {table}
              </code>
            ))}
          </span>
        ) : null}
        {unit.calls.length ? (
          <span className="guide-fact" title="Operations it calls">
            <PlugsConnectedIcon className="size-3 shrink-0" />
            {unit.calls.map(call => (
              <OperationLink key={`${call.operation}:${call.line}`} call={call} />
            ))}
          </span>
        ) : null}
      </span>
    </li>
  );
};

interface UnitListProps {
  units: readonly GuideUnit[];
  /** The file they are in. */
  path: string;
}

/** Whether a unit is one the rest of the code comes into the file by: used from outside it, or by nothing changed. */
function isEntry(unit: GuideUnit, path: string): boolean {
  return !unit.usedBy.length || unit.usedBy.some(user => user.path !== path);
}

/** A file's changed units, those the file is entered by first; the first few, and the rest when asked for. */
const UnitList: FC<UnitListProps> = ({ units, path }) => {
  const [all, setAll] = useState(false);
  if (!units.length) return null;
  const ordered = [...units.filter(unit => isEntry(unit, path)), ...units.filter(unit => !isEntry(unit, path))];
  const shown = all ? ordered : ordered.slice(0, UNITS_SHOWN);
  return (
    <ul className="guide-units">
      {shown.map(unit => (
        <UnitRow key={unit.id} unit={unit} />
      ))}
      {units.length > shown.length ? (
        <li className="guide-units-more">
          <button type="button" className="guide-more" onClick={() => setAll(true)}>
            and {units.length - shown.length} more changed in this file
          </button>
        </li>
      ) : null}
    </ul>
  );
};

interface ChangedCallsProps {
  calls: readonly OperationCall[];
}

/**
 * The operations a file calls from code the pull request left alone, when their contracts changed under it: the file
 * may read the same, and still be asking for something different.
 */
const ChangedCalls: FC<ChangedCallsProps> = ({ calls }) => {
  const changed = [...new Map(calls.filter(call => call.changed).map(call => [call.operation, call])).values()];
  if (!changed.length) return null;
  return (
    <p className="guide-units guide-changed-calls">
      <PlugsConnectedIcon className="size-3 shrink-0" />
      <span>Its unchanged code calls</span>
      <span className="guide-fact">
        {changed.map(call => (
          <OperationLink key={call.operation} call={call} />
        ))}
      </span>
    </p>
  );
};

/** What sits under the lines of a file: its threads, the comments waiting for a review, and one being written. */
function notesOf(
  entry: Entry,
  reading: ReturnType<typeof useGuide>,
  target: LineTarget | null
): DiffLineAnnotation<Note>[] {
  const path = entry.source?.path;
  const threads = reading.review.threads
    .filter(thread => thread.path === path)
    .map(thread => ({
      side: thread.side,
      lineNumber: thread.line ?? 0,
      metadata: { kind: 'thread', thread } satisfies Note
    }));
  const drafts = reading.drafts.all
    .filter(draft => draft.path === path)
    .map(draft => ({ side: draft.side, lineNumber: draft.line, metadata: { kind: 'draft', draft } satisfies Note }));
  const composing = target
    ? [{ side: target.side, lineNumber: target.line, metadata: { kind: 'composer', target } satisfies Note }]
    : [];
  return [...threads, ...drafts, ...composing];
}

interface FileDiffBodyProps {
  entry: Entry;
  diff: FileDiffMetadata;
}

/** A file's diff, with what is said on its lines and a way to say more. */
const FileDiffBody: FC<FileDiffBodyProps> = ({ entry, diff }) => {
  const reading = useGuide();
  const { review, drafts, wrap } = reading;
  const signedIn = Boolean(useSession()?.viewer);
  // The comment being written, and what is written of it: kept here, as its line can scroll out of view and back.
  const [target, setTarget] = useState<LineTarget | null>(null);
  const written = useRef('');
  const compose = (range: SelectedLineRange) => {
    const line = lineTarget({ ...entry, diff }, range);
    if (!line) return;
    written.current = '';
    setTarget(line);
  };
  const options: FileDiffOptions<Note, undefined> = {
    theme,
    diffStyle: 'unified',
    overflow: wrap ? 'wrap' : 'scroll',
    disableFileHeader: true,
    loadDiffFiles: fileDiff => loadSides(review.pull, fileDiff.name, fileDiff.prevName),
    enableGutterUtility: signedIn,
    onGutterUtilityClick: compose
  };
  return (
    <FileDiff<Note, undefined>
      fileDiff={diff}
      options={options}
      lineAnnotations={notesOf(entry, reading, target)}
      renderAnnotation={annotation => (
        <NoteView
          pull={review.pull}
          note={annotation.metadata}
          drafts={drafts}
          written={written.current}
          onWrite={body => {
            written.current = body;
          }}
          onCloseComposer={() => setTarget(null)}
        />
      )}
    />
  );
};

interface FileBlockProps {
  file: GuideFile;
}

interface KnownFileBlockProps extends FileBlockProps {
  /** The file as GitHub has it: its hunks, and what marks it viewed. */
  source: ReviewFile;
}

/** A file GitHub lists: folded as the reviewer left it, else when viewed, else as its stage starts it. */
const KnownFileBlock: FC<KnownFileBlockProps> = ({ file, source }) => {
  const reading = useGuide();
  const { review, viewed } = reading;
  const [state, setState] = useState<EntryState>({});
  const entry = fileEntry(source, file.folded);
  const update = (change: EntryState) => setState(current => ({ ...current, ...change }));
  const needsLoading = source.patch === null && !isBinary(source) && !state.full;
  const folded = state.folded ?? (viewed.isViewed(source) || file.folded);

  async function load() {
    update({ loading: true, error: undefined });
    try {
      update({ full: await fullDiff(review.pull, source), folded: false, loading: false });
    } catch (error) {
      update({ loading: false, error: error instanceof Error ? error.message : 'Could not load the diff.' });
    }
  }

  function toggle() {
    if (folded && needsLoading) {
      void load();
      return;
    }
    update({ folded: !folded });
  }

  const open = !folded && !needsLoading;
  return (
    <article id={anchors.file(file.path)} className={cn('guide-file', open && 'guide-file-open')}>
      <div className="guide-file-head">
        <EntryHeader
          entry={entry}
          folded={!open}
          state={state}
          viewed={viewed.isViewed(source)}
          url={`${review.pull.url}/files`}
          onToggle={toggle}
          onViewed={() => {
            // Marking a file viewed folds it away; unmarking opens it again.
            update({ folded: !viewed.isViewed(source) });
            viewed.toggle(source);
          }}
        />
      </div>
      {open ? (
        <>
          <UnitList units={file.units} path={file.path} />
          <ChangedCalls calls={file.calls} />
          <AgentNote note={noteOn(reading, file.path)} />
          <FileDiffBody entry={entry} diff={state.full ?? entry.diff} />
        </>
      ) : null}
    </article>
  );
};

/** A changed file of a stage. One GitHub's listing doesn't have is named, with nothing to open. */
export const FileBlock: FC<FileBlockProps> = ({ file }) => {
  const { files } = useGuide();
  const source = files.get(file.path);
  if (source) return <KnownFileBlock file={file} source={source} />;
  return (
    <article id={anchors.file(file.path)} className="guide-file">
      <p className="px-3 py-2 font-mono text-xs text-muted-foreground">
        {file.path}: not in GitHub’s list of this pull request’s files at this commit.
      </p>
    </article>
  );
};

interface FileGroupsProps {
  files: readonly GuideFile[];
}

/** A stage's files in order, each directory's under its name once there is more than one directory. */
export const FileGroups: FC<FileGroupsProps> = ({ files }) => {
  const groups = Map.groupBy(files, file => file.group);
  return (
    <div className="guide-files">
      {[...groups].map(([group, members]) => (
        <section key={group} className="guide-group">
          {groups.size > 1 && group ? (
            <h4 className="guide-group-name">
              <code>{group}/</code>
              <span>{members.length === 1 ? '1 file' : `${members.length} files`}</span>
            </h4>
          ) : null}
          {members.map(file => (
            <FileBlock key={file.path} file={file} />
          ))}
        </section>
      ))}
    </div>
  );
};
