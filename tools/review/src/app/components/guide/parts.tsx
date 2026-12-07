import type { Change, Note, Usage } from '@conservationtv/runner/guide';
import { cn } from '@conservationtv/ui/lib/utils';
import { parseDiffFromFile } from '@pierre/diffs';
import { File, FileDiff } from '@pierre/diffs/react';
import type { ComponentProps, FC, ReactNode } from 'react';
import { anchors, pageHref, useGuide } from '../../guide/reading.ts';
import { theme } from '../../highlighting.ts';
import { MarkdownBody } from '../common.tsx';
import { Link } from '../Link.tsx';

const changeLabels = { added: 'New', changed: 'Changed', removed: 'Removed' } satisfies Record<Change, string>;

interface ChangeBadgeProps extends ComponentProps<'span'> {
  change: Change;
}

export const ChangeBadge: FC<ChangeBadgeProps> = ({ change, children, className, ...props }) => (
  <span className={cn('guide-badge', `guide-badge-${change}`, className)} {...props}>
    {children ?? changeLabels[change]}
  </span>
);

interface SnippetProps {
  /** A file name, for the language it is highlighted as. */
  name: string;
  code: string;
}

/** Code as someone would write it, highlighted, without a file's header or line numbers. */
export const Snippet: FC<SnippetProps> = ({ name, code }) => (
  <File
    file={{ name, contents: code.replace(/\n$/, ''), cacheKey: `${name}:${code}` }}
    options={{ theme, disableFileHeader: true, disableLineNumbers: true, overflow: 'scroll' }}
  />
);

interface SnippetDiffProps extends SnippetProps {
  /** What the code was. */
  before: string;
}

export const SnippetDiff: FC<SnippetDiffProps> = ({ name, before, code }) => {
  if (before === code) return <Snippet name={name} code={code} />;
  const diff = parseDiffFromFile({ name, contents: before }, { name, contents: code });
  diff.cacheKey = `${name}:${before}:${code}`;
  return (
    <FileDiff
      fileDiff={diff}
      options={{
        theme,
        diffStyle: 'unified',
        disableFileHeader: true,
        disableLineNumbers: true,
        expandUnchanged: true,
        overflow: 'scroll'
      }}
    />
  );
};

interface PanelProps {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}

export const Panel: FC<PanelProps> = ({ label, children, className }) => (
  <figure className={cn('guide-panel', className)}>
    <figcaption>{label}</figcaption>
    {children}
  </figure>
);

interface UsageRowProps {
  usage: Usage;
}

const UsageRow: FC<UsageRowProps> = ({ usage }) => {
  const { review, guide, page } = useGuide();
  const where = guide.pages.find(each => each.id === usage.page);
  const file = usage.path.split('/').at(-1);
  const shown = where?.stages.some(stage => stage.files.some(each => each.path === usage.path)) ?? false;
  const location = (
    <>
      <span className="text-muted-foreground">{where && where.id !== page.id ? `${where.name} · ` : ''}</span>
      {file}:{usage.line}
    </>
  );
  return (
    <li className="guide-usage">
      <div className="guide-usage-where">
        {shown ? (
          <Link to={pageHref(review.pull.number, usage.page, anchors.file(usage.path))} title={usage.path}>
            {location}
          </Link>
        ) : (
          <span title={`${usage.path}, unchanged`}>{location}</span>
        )}
        {usage.within ? <code className="text-muted-foreground">in {usage.within}</code> : null}
        {usage.new ? <span className="guide-badge guide-badge-added">new</span> : null}
      </div>
      <pre className="guide-usage-code">{usage.text}</pre>
    </li>
  );
};

interface UsageListProps {
  uses: readonly Usage[];
  children: ReactNode;
}

/** Every place the workspace's own code uses something; its children when there is none. */
export const UsageList: FC<UsageListProps> = ({ uses, children }) =>
  uses.length ? (
    <ul className="guide-usages">
      {uses.map(usage => (
        <UsageRow key={`${usage.path}:${usage.line}`} usage={usage} />
      ))}
    </ul>
  ) : (
    <p className="text-[13px] text-muted-foreground">{children}</p>
  );

interface AgentNoteProps {
  note: Note | null;
}

export const AgentNote: FC<AgentNoteProps> = ({ note }) => {
  if (!note || !(note.says || note.checks.length)) return null;
  const checks = note.checks.map(check => `- ${check}`).join('\n');
  return (
    <div className="guide-note">
      <MarkdownBody text={[note.says, checks].filter(Boolean).join('\n\n')} />
    </div>
  );
};

interface AgentProseProps {
  text: string | undefined;
}

export const AgentProse: FC<AgentProseProps> = ({ text }) => (
  <AgentNote note={text ? { says: text, checks: [] } : null} />
);
