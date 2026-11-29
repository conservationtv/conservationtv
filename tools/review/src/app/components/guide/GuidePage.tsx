import type { GuidePage as Page, Stage } from '@conservationtv/runner/guide';
import { cn } from '@conservationtv/ui/lib/utils';
import type { FC, ReactNode } from 'react';
import {
  anchors,
  isEmpty,
  jump,
  openThreads,
  pageFiles,
  pageHref,
  readFiles,
  shortName,
  stageFiles,
  stageSummary,
  useGuide,
  useProgress
} from '../../guide/reading.ts';
import { Link } from '../Link.tsx';
import { DatabaseStage } from './DatabaseStage.tsx';
import { FileGroups } from './FileBlock.tsx';
import { OperationsStage } from './OperationsStage.tsx';
import { AgentProse } from './parts.tsx';
import { RoutesStage } from './RoutesStage.tsx';
import { ExportsStage, PackagesStage, ScreensStage } from './SurfaceStages.tsx';

// One page of the guide: a project of the workspace, read from top to bottom. Its header says what the project is and
// how much of it changed; then each stage in turn, under a heading that stays in view while the stage is read.

const layoutNames = { api: 'API', web: 'Web app', library: 'Package', repository: 'Workspace' } satisfies Record<
  Page['layout'],
  string
>;

interface StageBodyProps {
  stage: Stage;
}

/** What a stage shows, by its kind; a stage of plain code is its files. */
const StageBody: FC<StageBodyProps> = ({ stage }) => {
  if (stage.kind === 'packages') return <PackagesStage stage={stage} />;
  if (stage.kind === 'operations') return <OperationsStage stage={stage} />;
  if (stage.kind === 'routes') return <RoutesStage stage={stage} />;
  if (stage.kind === 'database') return <DatabaseStage stage={stage} />;
  if (stage.kind === 'screens') return <ScreensStage stage={stage} />;
  if (stage.kind === 'exports') return <ExportsStage stage={stage} />;
  return <FileGroups files={stage.files} />;
};

interface StageSectionProps {
  stage: Stage;
  /** Where it is among the page's stages, from 1. */
  number: number;
}

/** A stage: its heading, kept in view while it is read, what it is for, an agent's word on it, then what it holds. */
const StageSection: FC<StageSectionProps> = ({ stage, number }) => {
  const reading = useGuide();
  const [viewed, total] = useProgress(stageFiles(stage));
  const empty = isEmpty(stage);
  return (
    <section id={anchors.stage(stage.id)} className={cn('guide-stage', empty && 'guide-stage-empty')}>
      <header className="guide-stage-head">
        <span className="guide-stage-number">{number}</span>
        <h3>{stage.title}</h3>
        <span className="guide-stage-summary">{empty ? 'nothing changed' : stageSummary(stage)}</span>
        {total ? (
          <span className={cn('guide-stage-progress', viewed === total && 'guide-stage-done')}>
            {viewed}/{total} viewed
          </span>
        ) : null}
      </header>
      {empty ? null : (
        <div className="guide-stage-body">
          <p className="guide-stage-blurb">{stage.blurb}</p>
          <AgentProse text={reading.notes?.pages[reading.page.id]?.stages[stage.id]} />
          <StageBody stage={stage} />
        </div>
      )}
    </section>
  );
};

interface StatProps {
  label: string;
  children: ReactNode;
}

const Stat: FC<StatProps> = ({ label, children }) => (
  <div className="guide-stat">
    <dt>{label}</dt>
    <dd>{children}</dd>
  </div>
);

/** The top of a page: which project, what it is, how much changed, what to read before it, and its stages. */
const PageHeader: FC = () => {
  const { review, guide, page, notes } = useGuide();
  const files = pageFiles(page);
  const read = readFiles(files);
  const additions = read.reduce((sum, file) => sum + file.additions, 0);
  const deletions = read.reduce((sum, file) => sum + file.deletions, 0);
  const threads = openThreads(review, files);
  const before = guide.pages.filter(other => page.dependsOn.includes(other.id));
  const position = guide.pages.indexOf(page) + 1;
  return (
    <header className="guide-page-head">
      <p className="guide-eyebrow">
        {layoutNames[page.layout]} · page {position} of {guide.pages.length}
      </p>
      <h2>
        {shortName(page)} {page.dir ? <code>{page.dir}</code> : null}
      </h2>
      {page.description ? <p className="guide-page-description">{page.description}</p> : null}
      <AgentProse text={notes?.pages[page.id]?.summary} />
      <dl className="guide-stats">
        <Stat label="To read">
          {read.length} file{read.length === 1 ? '' : 's'}{' '}
          <span className="additions">+{additions.toLocaleString('en')}</span>{' '}
          <span className="deletions">−{deletions.toLocaleString('en')}</span>
        </Stat>
        <Stat label="Generated, folded">{files.length - read.length} files</Stat>
        <Stat label="Open threads">{threads.length}</Stat>
        {before.length ? (
          <Stat label="Builds on">
            {before.map((other, index) => (
              <span key={other.id}>
                {index ? ', ' : ''}
                <Link to={pageHref(review.pull.number, other.id)}>{shortName(other)}</Link>
              </span>
            ))}
          </Stat>
        ) : null}
      </dl>
      <ol className="guide-outline">
        {page.stages.map((stage, index) => (
          <li key={stage.id} className={cn(isEmpty(stage) && 'guide-outline-empty')}>
            <button type="button" onClick={() => jump(anchors.stage(stage.id))}>
              <span className="guide-stage-number">{index + 1}</span>
              <span className="guide-outline-title">{stage.title}</span>
              <span className="guide-outline-summary">{isEmpty(stage) ? 'nothing changed' : stageSummary(stage)}</span>
            </button>
          </li>
        ))}
      </ol>
    </header>
  );
};

/** The foot of a page: on to the next project, or the end of the pull request. */
const PageFooter: FC = () => {
  const { review, guide, page } = useGuide();
  const next = guide.pages[guide.pages.indexOf(page) + 1];
  return (
    <footer className="guide-page-foot">
      {next ? (
        <Link to={pageHref(review.pull.number, next.id)}>
          Next: {shortName(next)} <span className="text-muted-foreground">{layoutNames[next.layout]}</span> →
        </Link>
      ) : (
        <span className="text-muted-foreground">That is every page: the whole pull request.</span>
      )}
    </footer>
  );
};

/** The page being read, top to bottom. */
export const GuidePage: FC = () => {
  const { page } = useGuide();
  return (
    <>
      <PageHeader />
      {page.stages.map((stage, index) => (
        <StageSection key={stage.id} stage={stage} number={index + 1} />
      ))}
      <PageFooter />
    </>
  );
};
