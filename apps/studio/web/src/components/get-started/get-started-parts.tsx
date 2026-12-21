import type { ComponentProps, FC, ReactNode } from 'react';
import { CheckCircleIcon, CircleIcon, DownloadSimpleIcon, LifebuoyIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { Badge } from '@conservationtv/ui/components/badge';
import { Button } from '@conservationtv/ui/components/button';
import { cn } from '@conservationtv/ui/lib/utils';

import { GET_STARTED_STEPS, indexOfStep } from '@/components/get-started/get-started';
import { PLATFORM_NAMES, PLATFORMS, type Download, type Platform } from '@/lib/downloads';
import type { SetupStep } from '@/queries/organisations';

// The pieces every step of getting started is set down with: the list of steps beside it, its heading and prose, the
// boxes its choices are offered in, and where to ask for help.

export interface GetStartedStepListProps {
  /** The step being taken: those before it are done. */
  current: SetupStep;
  /** Goes back to a step already done; none when it can't be (the person can't change the organisation). */
  onGoBack?: (step: SetupStep) => void;
}

/** The steps, numbered, those done ticked and the current one marked; a done one goes back to it when pressed. */
export const GetStartedStepList: FC<GetStartedStepListProps> = ({ current, onGoBack }) => {
  const at = indexOfStep(current);
  return (
    <ol className="flex flex-col gap-1">
      {GET_STARTED_STEPS.map(({ step, title }, index) => (
        <li key={step}>
          <StepListItem
            number={index + 1}
            title={title}
            place={index < at ? 'done' : index === at ? 'current' : 'ahead'}
            onGoBack={onGoBack && (() => onGoBack(step))}
          />
        </li>
      ))}
    </ol>
  );
};

interface StepListItemProps {
  number: number;
  title: string;
  /** Whether the step is done, being taken, or still to come. */
  place: 'done' | 'current' | 'ahead';
  /** Goes back to it: offered only for a step that is done. */
  onGoBack?: () => void;
}

/** One step in the list: a button back to it once it is done and can be gone back to, a line otherwise. */
const StepListItem: FC<StepListItemProps> = ({ number, title, place, onGoBack }) => {
  const back = place === 'done' ? onGoBack : undefined;
  const className = cn(
    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-custom-13',
    place === 'current' ? 'bg-muted font-medium text-foreground' : 'text-custom-text-secondary',
    back && 'hover:bg-muted/60'
  );
  const content = (
    <>
      {place === 'done' ? (
        <CheckCircleIcon weight="fill" className="size-4 shrink-0 text-emerald-600" />
      ) : (
        <CircleIcon weight={place === 'current' ? 'bold' : 'regular'} className="size-4 shrink-0" />
      )}
      <span className="tabular-nums">{number}.</span>
      <span>{title}</span>
    </>
  );
  return back ? (
    <button type="button" className={className} onClick={back}>
      {content}
    </button>
  ) : (
    <div className={className} aria-current={place === 'current' ? 'step' : undefined}>
      {content}
    </div>
  );
};

export interface StepIntroProps {
  title: string;
  /** What the step is for, in a paragraph or two. */
  children: ReactNode;
}

/** A step's heading and what it is for. */
export const StepIntro: FC<StepIntroProps> = ({ title, children }) => {
  return (
    <div className="flex flex-col gap-2">
      <h2 className="text-custom-18 font-semibold text-foreground">{title}</h2>
      <div className="flex max-w-prose flex-col gap-2 text-custom-13 text-custom-text-secondary">{children}</div>
    </div>
  );
};

/** The boxes a step offers its ways in: one large, the one most people take, and smaller ones beside it. */
export const ChoiceBoxes: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('grid gap-3 md:grid-cols-[2fr_1fr_1fr]', className)} {...props} />;
};

export interface ChoiceBoxProps extends ComponentProps<'div'> {
  /** The way most people take, set larger and first. */
  primary?: boolean;
}

/** One way in, as a box: a heading, a line or two on it, and what to do. */
export const ChoiceBox: FC<ChoiceBoxProps> = ({ primary, className, ...props }) => {
  return (
    <div
      className={cn(
        'flex flex-col gap-3 rounded-xl border border-border bg-card p-4',
        primary && 'border-primary/40 bg-primary/5 md:p-5',
        className
      )}
      {...props}
    />
  );
};

export const ChoiceTitle: FC<ComponentProps<'h3'>> = ({ className, ...props }) => {
  return (
    <h3 className={cn('flex items-center gap-2 text-custom-14 font-medium text-foreground', className)} {...props} />
  );
};

export const ChoiceDescription: FC<ComponentProps<'p'>> = ({ className, ...props }) => {
  return <p className={cn('text-custom-12 text-custom-text-secondary', className)} {...props} />;
};

/** Said of what isn't made yet. */
export const ComingSoon: FC = () => {
  return (
    <Badge variant="outline" className="font-normal text-muted-foreground">
      Coming soon
    </Badge>
  );
};

export interface DownloadLinksProps {
  /** The app's downloads, for every platform it is made for. */
  downloads: readonly Download[];
  /** The platform this browser is on, whose downloads come first and larger; none when it can't be told. */
  platform: Platform | undefined;
  /** What to call the download for this platform: "Download for macOS". */
  name?: string;
}

/**
 * Downloads for an app: those for this computer as buttons, then the other platforms' as links, so someone setting up
 * a different machine than the one they're browsing on finds theirs. A platform the app isn't made for yet is said to
 * be coming.
 */
export const DownloadLinks: FC<DownloadLinksProps> = ({ downloads, platform, name = 'Download' }) => {
  const mine = downloads.filter(download => download.platform === platform);
  const others = downloads.filter(download => download.platform !== platform);
  const made = new Set(downloads.map(download => download.platform));
  const coming = PLATFORMS.filter(candidate => !made.has(candidate));
  return (
    <div className="flex flex-col gap-2">
      {mine.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {mine.map(download => (
            <Button key={download.url} nativeButton={false} render={<a href={download.url} />}>
              <DownloadSimpleIcon />
              {name} for {PLATFORM_NAMES[download.platform]}
              {download.label && ` (${download.label})`}
            </Button>
          ))}
        </div>
      ) : (
        platform && (
          <p className="flex items-center gap-2 text-custom-12 text-custom-text-secondary">
            For {PLATFORM_NAMES[platform]} <ComingSoon />
          </p>
        )
      )}
      {(others.length > 0 || coming.some(candidate => candidate !== platform)) && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-custom-12 text-custom-text-secondary">
          {others.length > 0 && (mine.length > 0 ? 'Also for' : 'For')}
          {others.map(download => (
            <a
              key={download.url}
              href={download.url}
              className="text-foreground underline underline-offset-2 hover:no-underline"
            >
              {PLATFORM_NAMES[download.platform]}
              {download.label && ` (${download.label})`}
            </a>
          ))}
          {coming
            .filter(candidate => candidate !== platform)
            .map(candidate => (
              <span key={candidate} className="inline-flex items-center gap-1.5">
                {PLATFORM_NAMES[candidate]} <ComingSoon />
              </span>
            ))}
        </p>
      )}
    </div>
  );
};

/** Where someone stuck is pointed: the guides, and the people behind conservation.tv. */
export const NeedHelp: FC = () => {
  return (
    <p className="flex items-center gap-2 text-custom-12 text-custom-text-secondary">
      <LifebuoyIcon className="size-4 shrink-0" />
      <span>
        Need some help?{' '}
        <Link to="/docs" className="text-foreground underline underline-offset-2 hover:no-underline">
          Read the guides
        </Link>
        , or get in touch with a volunteer.
      </span>
    </p>
  );
};

export interface WaitingProps {
  /** What is being waited for. */
  children: ReactNode;
}

/** What waiting on something looks like: a pulsing dot and what is being waited for. */
export const Waiting: FC<WaitingProps> = ({ children }) => {
  return (
    <p className="flex items-center gap-2.5 text-custom-13 text-custom-text-secondary" role="status">
      <span className="relative flex size-2.5 shrink-0">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
        <span className="relative inline-flex size-2.5 rounded-full bg-primary" />
      </span>
      {children}
    </p>
  );
};

/** The actions at a step's foot: going on, and the ways around it. */
export const StepActions: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('flex flex-wrap items-center gap-2 border-t border-border pt-4', className)} {...props} />;
};
