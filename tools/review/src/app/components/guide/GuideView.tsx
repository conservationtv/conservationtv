import type { GuidePage as Page, GuideReport, Stage } from '@conservationtv/runner/guide';
import { Badge } from '@conservationtv/ui/components/badge';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { Toggle } from '@conservationtv/ui/components/toggle';
import { cn } from '@conservationtv/ui/lib/utils';
import { Virtualizer, WorkerPoolContextProvider } from '@pierre/diffs/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FC } from 'react';
import type { Review } from '../../../shared/review.ts';
import { guideQuery, notesQuery } from '../../api.ts';
import { useDrafts } from '../../drafts.ts';
import {
  anchors,
  GuideContext,
  isEmpty,
  jump,
  openThreads,
  pageFiles,
  pageHref,
  shortName,
  stageFiles,
  stageSummary,
  useGuide,
  useProgress,
  type GuideReading
} from '../../guide/reading.ts';
import { highlighterOptions, poolOptions } from '../../highlighting.ts';
import { useSwitch } from '../../preferences.ts';
import { useViewed } from '../../viewed.ts';
import { Link } from '../Link.tsx';
import { ReviewSubmit } from '../ReviewSubmit.tsx';
import { GuidePage } from './GuidePage.tsx';

const SCROLLER = 'guide-scroll';

function useCurrentStage(page: Page): string | null {
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    const scroller = document.querySelector(`.${SCROLLER}`);
    if (!scroller) return undefined;
    const onScroll = () => {
      const top = scroller.getBoundingClientRect().top + 64;
      const passed = page.stages.filter(stage => {
        const section = document.getElementById(anchors.stage(stage.id));
        return section ? section.getBoundingClientRect().top <= top : false;
      });
      setCurrent(passed.at(-1)?.id ?? null);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [page]);
  return current;
}

interface StageItemProps {
  stage: Stage;
  number: number;
  current: boolean;
}

const StageItem: FC<StageItemProps> = ({ stage, number, current }) => {
  const [viewed, total] = useProgress(stageFiles(stage));
  const empty = isEmpty(stage);
  return (
    <li>
      <button
        type="button"
        className={cn('guide-rail-stage', current && 'guide-rail-current', empty && 'guide-rail-empty')}
        onClick={() => jump(anchors.stage(stage.id))}
      >
        <span className="guide-stage-number">{number}</span>
        <span className="guide-rail-title">{stage.title}</span>
        <span className="guide-rail-count">
          {total ? (viewed === total ? '✓' : `${viewed}/${total}`) : empty ? '—' : stageSummary(stage).split(' ')[0]}
        </span>
      </button>
    </li>
  );
};

interface PageItemProps {
  page: Page;
  current: boolean;
  stage: string | null;
}

const PageItem: FC<PageItemProps> = ({ page, current, stage }) => {
  const { review } = useGuide();
  const files = pageFiles(page);
  const [viewed, total] = useProgress(files);
  const threads = openThreads(review, files).length;
  return (
    <li className={cn('guide-rail-page', current && 'guide-rail-page-current')}>
      <Link to={pageHref(review.pull.number, page.id)} className="guide-rail-page-link">
        <span className="guide-rail-page-name">{shortName(page)}</span>
        {threads ? <Badge variant="secondary">{threads}</Badge> : null}
        <span className="guide-rail-count">{total && viewed === total ? '✓' : `${viewed}/${total}`}</span>
      </Link>
      <span className="guide-rail-meter" aria-hidden>
        <span style={{ width: `${total ? (viewed / total) * 100 : 0}%` }} />
      </span>
      {current ? (
        <ol className="guide-rail-stages">
          {page.stages.map((each, index) => (
            <StageItem key={each.id} stage={each} number={index + 1} current={each.id === stage} />
          ))}
        </ol>
      ) : null}
    </li>
  );
};

const GuideRail: FC = () => {
  const { guide, page } = useGuide();
  const stage = useCurrentStage(page);
  return (
    <nav aria-label="Pages" className="guide-rail">
      <ol>
        {guide.pages.map(each => (
          <PageItem key={each.id} page={each} current={each.id === page.id} stage={stage} />
        ))}
      </ol>
    </nav>
  );
};

interface NoGuideProps {
  review: Review;
}

const NoGuide: FC<NoGuideProps> = ({ review }) => (
  <main className="page narrow flex flex-col gap-2 text-[13px]">
    <p className="font-medium">No guide at {review.pull.headSha.slice(0, 7)}</p>
    <p className="text-muted-foreground">
      The guide lays the pull request out a page per project, each in stages. It is made with the other reports when the
      pull request is signed off, or on its own:
    </p>
    <code className="w-fit rounded bg-muted px-2 py-1 text-xs select-all">
      pnpm signoff guide --pr {review.pull.number}
    </code>
  </main>
);

interface GuideViewProps {
  review: Review;
  pageId: string | undefined;
}

interface LoadedGuideProps extends GuideViewProps {
  guide: GuideReport;
}

const LoadedGuide: FC<LoadedGuideProps> = ({ review, guide, pageId }) => {
  const viewed = useViewed(review);
  const drafts = useDrafts(review);
  const [wrap, toggleWrap] = useSwitch('wrap', false);
  const [showNotes, toggleNotes] = useSwitch('guide-notes', true);
  const notes = useQuery(notesQuery(review.pull.headSha));
  const page = guide.pages.find(each => each.id === pageId) ?? guide.pages[0];
  useEffect(() => {
    // A link to a part of the page lands on it once the page is drawn.
    const id = window.location.hash.slice(1);
    const landed = id ? requestAnimationFrame(() => jump(id)) : 0;
    return () => cancelAnimationFrame(landed);
  }, [page?.id]);
  if (!page) return <main className="page narrow muted">This pull request changes no files.</main>;
  const reading: GuideReading = {
    review,
    guide,
    page,
    notes: showNotes ? (notes.data ?? null) : null,
    viewed,
    drafts,
    wrap,
    files: new Map(review.files.map(file => [file.path, file]))
  };
  return (
    <GuideContext value={reading}>
      <main className="guide">
        <nav className="story-nav" aria-label="Guide">
          <p className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
            {guide.pages.length} pages, in the order they build on each other: every changed file is in exactly one
          </p>
          <ReviewSubmit review={review} drafts={drafts} />
          <div className="flex shrink-0 gap-0.5" role="group" aria-label="View">
            {notes.data ? (
              <Toggle variant="outline" size="sm" pressed={showNotes} onPressedChange={toggleNotes}>
                Agent notes
              </Toggle>
            ) : null}
            <Toggle variant="outline" size="sm" pressed={wrap} onPressedChange={toggleWrap}>
              Wrap
            </Toggle>
          </div>
        </nav>
        <div className="guide-body">
          <GuideRail />
          <Virtualizer key={page.id} className={SCROLLER} contentClassName="guide-page">
            <GuidePage />
          </Virtualizer>
        </div>
      </main>
    </GuideContext>
  );
};

export const GuideView: FC<GuideViewProps> = ({ review, pageId }) => {
  const guide = useQuery(guideQuery(review.pull.headSha));
  if (guide.isPending) {
    return (
      <main className="page narrow flex items-center gap-2 text-muted-foreground">
        <Spinner /> Reading the guide…
      </main>
    );
  }
  if (!guide.data) return <NoGuide review={review} />;
  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      <LoadedGuide review={review} guide={guide.data} pageId={pageId} />
    </WorkerPoolContextProvider>
  );
};
