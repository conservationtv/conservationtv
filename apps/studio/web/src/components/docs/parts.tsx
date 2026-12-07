import type { FC } from 'react';
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BooksIcon,
  CaretDownIcon,
  ListChecksIcon,
  SignpostIcon,
  WarningIcon
} from '@phosphor-icons/react';
import { Link as RouterLink } from 'react-router';
import type {
  AnchorProps,
  ChecklistItemProps,
  ChecklistProps,
  CodeBlockProps,
  ExternalLinkProps,
  FoldProps,
  GlossaryTermProps,
  LinkProps,
  PartChildren,
  StepProps
} from '@conservationtv/content/parts';
import { cn } from '@conservationtv/ui/lib/utils';

// The studio's component for each part a document is made of (packages/content/src/parts.ts). Documents are compiled
// at build time into these parts; ContentComponents (docs-layout.tsx) hands this map to every page that shows one.
// Nothing here needs script to work: folds are <details>, links are links and the checklist's boxes are plain inputs,
// so a pre-rendered page reads the same before the app loads. The map of them is doc-parts.ts.
//
// The look: prose on the warm canvas, and the parts a reader acts on (choices, sub-steps, folds, the checklist) as
// quiet white cards. Watch-outs carry the warning colour as a tint, never a fill, so a page of them still reads calmly.

/** A card on the canvas: white, with an edge just strong enough to see. */
const cardClassName = 'rounded-xl bg-card shadow-xs ring-1 ring-foreground/8';

const linkClassName =
  'font-medium text-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:decoration-foreground';

/** Headings that are linked to land clear of the window's top edge. */
const anchorClassName = 'scroll-mt-8';

/** The steps, joined by a line from each number to the next. */
export const Steps: FC<PartChildren> = ({ children }) => <ol className="flex flex-col">{children}</ol>;

/**
 * A numbered step. Wide, the number sits in a rail with a line down to the next; on a narrow screen the rail would
 * cost the content its width, so the number sits beside the title instead and the content takes the full width.
 */
export const Step: FC<StepProps & PartChildren> = ({ id, number, children }) => (
  <li
    id={id}
    className={cn(
      'group/step relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 @md/doc:gap-x-4',
      anchorClassName
    )}
  >
    <span
      aria-hidden="true"
      className="relative z-10 col-start-1 row-start-1 flex size-7 items-center justify-center rounded-full bg-card text-custom-12 font-semibold tabular-nums shadow-xs ring-1 ring-foreground/15"
    >
      {number}
    </span>
    <span
      aria-hidden="true"
      className="absolute top-9 bottom-2 left-3.5 hidden w-px bg-foreground/12 group-last/step:hidden @md/doc:block"
    />
    <div className="col-span-2 col-start-1 row-start-1 flex min-w-0 flex-col gap-3 pb-10 group-last/step:pb-0 @md/doc:col-span-1 @md/doc:col-start-2">
      {children}
    </div>
  </li>
);

/** Clear of the number beside it on a narrow screen, where the two share a row. */
export const StepTitle: FC<PartChildren> = ({ children }) => (
  <h2 className="flex min-h-7 items-center pl-10 text-custom-17 leading-6 font-semibold tracking-tight text-balance @md/doc:pl-0">
    {children}
  </h2>
);

export const Folds: FC<PartChildren> = ({ children }) => <div className="flex flex-col gap-3">{children}</div>;

/** A section that opens and closes; the first starts open. */
export const Fold: FC<FoldProps & PartChildren> = ({ id, open, children }) => (
  <details
    id={id}
    open={open}
    className={cn(cardClassName, 'group/fold [&>*:not(summary)]:mx-5 [&>*:not(summary)]:mb-5', anchorClassName)}
  >
    {children}
  </details>
);

export const FoldTitle: FC<PartChildren> = ({ children }) => (
  <summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3 text-custom-15 font-semibold hover:bg-interaction-hover focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
    <span className="flex-1 text-balance">{children}</span>
    <CaretDownIcon
      aria-hidden="true"
      className="size-4 shrink-0 text-muted-foreground transition-transform group-open/fold:rotate-180"
    />
  </summary>
);

export const Sections: FC<PartChildren> = ({ children }) => (
  <div className="flex flex-col divide-y divide-foreground/8">{children}</div>
);

export const Section: FC<AnchorProps & PartChildren> = ({ id, children }) => (
  <section id={id} className={cn('flex flex-col gap-3 py-8 first:pt-0 last:pb-0', anchorClassName)}>
    {children}
  </section>
);

export const SectionTitle: FC<PartChildren> = ({ children }) => (
  <h2 className="text-custom-17 leading-6 font-semibold tracking-tight text-balance">{children}</h2>
);

/** A sub-step, as a card: choices link down to them, and the one linked to is outlined. */
export const SubStep: FC<AnchorProps & PartChildren> = ({ id, children }) => (
  <div
    id={id}
    className={cn(
      cardClassName,
      'flex flex-col gap-2.5 p-4 transition-shadow target:ring-2 target:ring-foreground/30',
      anchorClassName
    )}
  >
    {children}
  </div>
);

export const SubStepTitle: FC<PartChildren> = ({ children }) => (
  <h3 className="text-custom-15 leading-6 font-semibold text-balance">{children}</h3>
);

export const Intro: FC<PartChildren> = ({ children }) => (
  <p className="text-pretty text-muted-foreground">{children}</p>
);

export const Paragraph: FC<PartChildren> = ({ children }) => <p className="text-pretty">{children}</p>;

export const Picks: FC<PartChildren> = ({ children }) => <ul className="flex flex-col gap-2.5">{children}</ul>;

/** A plain item, with a small dot for its bullet. */
export const Pick: FC<PartChildren> = ({ children }) => (
  <li className="relative pl-5 text-pretty before:absolute before:top-[0.65em] before:left-1 before:size-1.5 before:rounded-full before:bg-foreground/30 [&>ol]:mt-2.5 [&>ul]:mt-2.5">
    {children}
  </li>
);

/** Something that catches people out: tinted, with the warning mark, and "Watch out" for screen readers. */
export const WatchOut: FC<PartChildren> = ({ children }) => (
  <li className="flex gap-2 rounded-lg bg-custom-warning/10 px-3 py-2 text-pretty ring-1 ring-custom-warning/25 ring-inset">
    <WarningIcon aria-hidden="true" weight="fill" className="mt-[0.2em] size-3.5 shrink-0 text-custom-warning" />
    <div className="min-w-0">
      <span className="sr-only">Watch out: </span>
      {children}
    </div>
  </li>
);

/** A pointer elsewhere: an outside guide, another page. */
export const Aside: FC<PartChildren> = ({ children }) => (
  <li className="flex gap-2 pl-0.5 text-pretty text-muted-foreground">
    <ArrowRightIcon aria-hidden="true" className="mt-[0.3em] size-3 shrink-0" />
    <div className="min-w-0">{children}</div>
  </li>
);

export const OrderedPicks: FC<PartChildren> = ({ children }) => (
  <ol className="flex list-decimal flex-col gap-2.5 pl-6 marker:font-semibold marker:text-muted-foreground marker:tabular-nums">
    {children}
  </ol>
);

export const OrderedPick: FC<PartChildren> = ({ children }) => (
  <li className="pl-1.5 text-pretty [&>ol]:mt-2.5 [&>ul]:mt-2.5">{children}</li>
);

/** The options side by side, once the body is wide enough for two. */
export const Choices: FC<PartChildren> = ({ children }) => (
  <ul className="grid gap-3 @lg/doc:grid-cols-2">{children}</ul>
);

/** One option: its title and when it fits, its watch-outs, and a footer with where to go for it. */
export const Choice: FC<PartChildren> = ({ children }) => (
  <li className={cn(cardClassName, 'flex flex-col gap-2.5 p-4')}>{children}</li>
);

export const ChoiceTitle: FC<PartChildren> = ({ children }) => (
  <h3 className="text-custom-15 leading-6 font-semibold">{children}</h3>
);

export const ChoiceFit: FC<PartChildren> = ({ children }) => (
  <p className="-mt-1.5 text-pretty text-muted-foreground">{children}</p>
);

/** Where the choice is followed up, further down the page as a rule: the card's footer, across its width. */
export const ChoiceLink: FC<LinkProps & PartChildren> = ({ to, children }) => (
  <p className="-mx-5 mt-auto -mb-5 border-t border-foreground/8">
    <RouterLink
      to={to}
      className="flex items-center justify-between gap-2 rounded-b-xl px-5 py-3 font-medium hover:bg-interaction-hover focus-visible:outline-2 focus-visible:outline-ring"
    >
      {children}
      <ArrowDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
    </RouterLink>
  </p>
);

export const Sources: FC<PartChildren> = ({ children }) => (
  <details className="group/sources text-custom-12 text-muted-foreground [&>*:not(summary)]:mt-2 [&>*:not(summary)]:pl-6">
    <summary className="flex w-fit cursor-pointer list-none items-center gap-2 font-medium hover:text-foreground [&::-webkit-details-marker]:hidden">
      <BooksIcon aria-hidden="true" className="size-3.5" />
      Sources
      <CaretDownIcon aria-hidden="true" className="size-3 transition-transform group-open/sources:rotate-180" />
    </summary>
    {children}
  </details>
);

/** Things to tick off, which cross out as they are. The ticks aren't kept: they're for the moment. */
export const Checklist: FC<ChecklistProps & PartChildren> = ({ id, children }) => (
  <section aria-labelledby={`${id}-checklist`} className={cn(cardClassName, 'flex flex-col gap-3 p-4')}>
    <h2 id={`${id}-checklist`} className="flex items-center gap-2 text-custom-15 font-semibold">
      <ListChecksIcon aria-hidden="true" className="size-4 text-muted-foreground" />
      Checklist
    </h2>
    <ul className="flex flex-col gap-1">{children}</ul>
  </section>
);

export const ChecklistItem: FC<ChecklistItemProps & PartChildren> = ({ index, children }) => (
  <li>
    <label className="-mx-2 flex cursor-pointer gap-3 rounded-md px-2 py-1.5 text-pretty hover:bg-interaction-hover has-checked:text-muted-foreground has-checked:line-through">
      <input
        type="checkbox"
        value={index}
        className="mt-[0.25em] size-3.5 shrink-0 cursor-pointer rounded accent-foreground"
      />
      <span>{children}</span>
    </label>
  </li>
);

interface SideNoteProps extends PartChildren {
  label: string;
  icon: typeof SignpostIcon;
}

/** A note beside the page, under a small label with its icon. */
const SideNote: FC<SideNoteProps> = ({ label, icon: NoteIcon, children }) => (
  <div className="flex flex-col gap-1.5 text-custom-13 leading-5 text-pretty">
    <p className="flex items-center gap-1.5 text-custom-11 font-semibold tracking-custom-label text-muted-foreground uppercase">
      <NoteIcon aria-hidden="true" className="size-3" />
      {label}
    </p>
    {children}
  </div>
);

export const Else: FC<PartChildren> = ({ children }) => (
  <SideNote label="Not what you need?" icon={SignpostIcon}>
    {children}
  </SideNote>
);

export const Next: FC<PartChildren> = ({ children }) => (
  <SideNote label="Next" icon={ArrowRightIcon}>
    {children}
  </SideNote>
);

export const CodeBlock: FC<CodeBlockProps & PartChildren> = ({ language, children }) => (
  <pre
    data-language={language ?? undefined}
    className="overflow-x-auto rounded-xl bg-foreground/[0.035] px-4 py-3 font-mono text-custom-12 leading-5 ring-1 ring-foreground/8"
  >
    <code>{children}</code>
  </pre>
);

export const Strong: FC<PartChildren> = ({ children }) => <strong className="font-semibold">{children}</strong>;

export const Emphasis: FC<PartChildren> = ({ children }) => <em>{children}</em>;

export const Code: FC<PartChildren> = ({ children }) => (
  <code className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[0.85em]">{children}</code>
);

export const Break: FC<PartChildren> = () => <br />;

export const Link: FC<LinkProps & PartChildren> = ({ to, children }) => (
  <RouterLink to={to} className={linkClassName}>
    {children}
  </RouterLink>
);

/** A link out of the app, opening in a new tab, with the arrow that says so. */
export const ExternalLink: FC<ExternalLinkProps & PartChildren> = ({ href, children }) => (
  <a href={href} target="_blank" rel="noreferrer" className={cn(linkClassName, 'inline-flex items-baseline gap-0.5')}>
    {children}
    <ArrowUpRightIcon aria-hidden="true" className="size-2.5 self-center" />
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
);

/** A word with an entry in the glossary, underlined with dots to tell it from other links. */
export const GlossaryTerm: FC<GlossaryTermProps & PartChildren> = ({ to, children }) => (
  <RouterLink
    to={to}
    className="underline decoration-foreground/45 decoration-dotted decoration-[1.5px] underline-offset-[3px] hover:decoration-solid"
  >
    {children}
  </RouterLink>
);
