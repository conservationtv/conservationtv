import type { ComponentType, ReactNode } from 'react';

export interface PlainProps {}

export interface AnchorProps {
  readonly id: string;
}

export interface StepProps {
  readonly id: string;
  readonly number: number;
}

export interface FoldProps {
  readonly id: string;
  readonly open: boolean;
}

export interface LinkProps {
  readonly to: string;
}

export interface ExternalLinkProps {
  readonly href: string;
}

export interface GlossaryTermProps {
  /** The term's id, which is its anchor in the glossary document. */
  readonly term: string;
  readonly to: string;
}

export interface ChecklistProps {
  readonly id: string;
}

export interface ChecklistItemProps {
  readonly index: number;
}

export interface CodeBlockProps {
  readonly language: string | null;
}

/** Each part's props. The keys are the vocabulary: a document can only be made of these. */
export interface PartProps {
  readonly Steps: PlainProps;
  readonly Step: StepProps;
  readonly StepTitle: PlainProps;
  readonly Folds: PlainProps;
  readonly Fold: FoldProps;
  readonly FoldTitle: PlainProps;
  /** A layout of `sections`, the default: each `##` is a plain section. */
  readonly Sections: PlainProps;
  readonly Section: AnchorProps;
  readonly SectionTitle: PlainProps;
  readonly SubStep: AnchorProps;
  readonly SubStepTitle: PlainProps;
  readonly Intro: PlainProps;
  readonly Paragraph: PlainProps;
  readonly Picks: PlainProps;
  readonly Pick: PlainProps;
  readonly WatchOut: PlainProps;
  readonly Aside: PlainProps;
  readonly OrderedPicks: PlainProps;
  readonly OrderedPick: PlainProps;
  readonly Choices: PlainProps;
  readonly Choice: PlainProps;
  readonly ChoiceTitle: PlainProps;
  readonly ChoiceFit: PlainProps;
  readonly ChoiceLink: LinkProps;
  readonly Sources: PlainProps;
  readonly Checklist: ChecklistProps;
  readonly ChecklistItem: ChecklistItemProps;
  readonly Else: PlainProps;
  readonly Next: PlainProps;
  readonly CodeBlock: CodeBlockProps;
  readonly Strong: PlainProps;
  readonly Emphasis: PlainProps;
  readonly Code: PlainProps;
  readonly Break: PlainProps;
  readonly Link: LinkProps;
  readonly ExternalLink: ExternalLinkProps;
  readonly GlossaryTerm: GlossaryTermProps;
}

export type PartName = keyof PartProps;

export interface ContentPartOf<Name extends PartName> {
  readonly part: Name;
  readonly props: PartProps[Name];
  readonly children: readonly ContentNode[];
}

export type ContentPart = { [Name in PartName]: ContentPartOf<Name> }[PartName];

export interface ContentText {
  readonly text: string;
}

export type ContentNode = ContentText | ContentPart;

export interface PartChildren {
  readonly children?: ReactNode;
}

/** The app's component for each part. Leaving one out is a type error, so every part a document can use renders. */
export type PartComponents = { readonly [Name in PartName]: ComponentType<PartProps[Name] & PartChildren> };

export const CATEGORIES = ['guide', 'fix', 'tip'] as const;
export type Category = (typeof CATEGORIES)[number];

export const LAYOUTS = ['sections', 'steps', 'folds'] as const;
export type Layout = (typeof LAYOUTS)[number];

export interface DocumentSummary {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly category: Category | null;
  readonly checked: string | null;
  readonly order: number;
}

export interface ContentDocument extends DocumentSummary {
  readonly layout: Layout;
  readonly summary: readonly ContentNode[];
  readonly main: readonly ContentNode[];
  readonly side: readonly ContentNode[];
}
