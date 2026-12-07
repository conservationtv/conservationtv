import type { ComponentType, ReactNode } from 'react';

// The closed set of parts a document compiles to (src/syntax.ts) and an app renders (src/runtime.tsx). Shared by the
// build, in Node, and the app, in the browser, so it holds types and plain values only.
//
// A document is a tree of these parts with text at its leaves. Every part's props are JSON: anything richer, such as a
// step's title, is a child part (`StepTitle`) rather than a prop, so the app composes it.

/** A part with nothing to say beyond its children. */
export interface PlainProps {}

/** A part that can be linked to: `#id` on its page. */
export interface AnchorProps {
  readonly id: string;
}

export interface StepProps {
  readonly id: string;
  /** From 1, in the order the steps are written. */
  readonly number: number;
}

export interface FoldProps {
  readonly id: string;
  /** The first fold starts open. */
  readonly open: boolean;
}

/** A link inside the app: another document (`/docs/power#usb-c`) or a part of this one (`#hub-at-home`). */
export interface LinkProps {
  readonly to: string;
}

/** A link out of the app. */
export interface ExternalLinkProps {
  readonly href: string;
}

export interface GlossaryTermProps {
  /** The term's id, which is its anchor in the glossary document. */
  readonly term: string;
  readonly to: string;
}

export interface ChecklistProps {
  /** The document's id, for keeping ticks apart between documents. */
  readonly id: string;
}

export interface ChecklistItemProps {
  /** From 0, in the order the items are written. */
  readonly index: number;
}

export interface CodeBlockProps {
  /** The fence's info string, when it has one. */
  readonly language: string | null;
}

/** Each part's props. The keys are the vocabulary: a document can only be made of these. */
export interface PartProps {
  /** A layout of `steps`: each `##` is a numbered step, each `###` under it a sub-step. */
  readonly Steps: PlainProps;
  readonly Step: StepProps;
  readonly StepTitle: PlainProps;
  /** A layout of `folds`: each `##` is a section that opens and closes. */
  readonly Folds: PlainProps;
  readonly Fold: FoldProps;
  readonly FoldTitle: PlainProps;
  /** A layout of `sections`, the default: each `##` is a plain section. */
  readonly Sections: PlainProps;
  readonly Section: AnchorProps;
  readonly SectionTitle: PlainProps;
  /** A `###` under any of them. */
  readonly SubStep: AnchorProps;
  readonly SubStepTitle: PlainProps;
  /** The paragraph straight after a heading: the line that introduces what follows. */
  readonly Intro: PlainProps;
  readonly Paragraph: PlainProps;
  /** `- ` lists, of plain items (`Pick`), watch-outs (`- ! `) and asides (`- -> `). */
  readonly Picks: PlainProps;
  readonly Pick: PlainProps;
  readonly WatchOut: PlainProps;
  readonly Aside: PlainProps;
  /** `1. ` lists: instructions in order. */
  readonly OrderedPicks: PlainProps;
  readonly OrderedPick: PlainProps;
  /** `::::choose` with an `:::option[Title]` per choice. */
  readonly Choices: PlainProps;
  readonly Choice: PlainProps;
  readonly ChoiceTitle: PlainProps;
  readonly ChoiceFit: PlainProps;
  readonly ChoiceLink: LinkProps;
  /** `:::sources`: what the document was checked against. */
  readonly Sources: PlainProps;
  /** `:::checklist`: "Before you start", items to tick that restate the document's own steps. */
  readonly Checklist: ChecklistProps;
  readonly ChecklistItem: ChecklistItemProps;
  /** `:::else`: when this document is the wrong one, and where to go instead. */
  readonly Else: PlainProps;
  /** `:::next`: where to go after this document. */
  readonly Next: PlainProps;
  readonly CodeBlock: CodeBlockProps;
  readonly Strong: PlainProps;
  readonly Emphasis: PlainProps;
  readonly Code: PlainProps;
  readonly Break: PlainProps;
  readonly Link: LinkProps;
  readonly ExternalLink: ExternalLinkProps;
  /** `[[term]]` or `[[term|text]]`. */
  readonly GlossaryTerm: GlossaryTermProps;
}

export type PartName = keyof PartProps;

export interface ContentPartOf<Name extends PartName> {
  readonly part: Name;
  readonly props: PartProps[Name];
  readonly children: readonly ContentNode[];
}

export type ContentPart = { [Name in PartName]: ContentPartOf<Name> }[PartName];

/** Text, at the leaves of the tree. */
export interface ContentText {
  readonly text: string;
}

/** Text, or a part. */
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

/** What a list of documents shows: enough to link to each one and say what it is. */
export interface DocumentSummary {
  /** The file's path under the content folder, without `.md`: `fix/camera-offline`. */
  readonly id: string;
  /** Where the document is in the app: the plugin's base and its id, `/docs/fix/camera-offline`. */
  readonly path: string;
  /** The document's `# heading`, as text. */
  readonly title: string;
  readonly description: string;
  readonly category: Category | null;
  /** The day every claim in it was last checked against its sources, `YYYY-MM-DD`. */
  readonly checked: string | null;
  /** Where it sorts among the others; lower first, then by title. */
  readonly order: number;
}

/** A whole document, split into the places a page puts them. */
export interface ContentDocument extends DocumentSummary {
  readonly layout: Layout;
  /** The blockquote straight after the heading: the whole answer in a paragraph. */
  readonly summary: readonly ContentNode[];
  /** The body: the steps, folds or sections, then the sources and the checklist. */
  readonly main: readonly ContentNode[];
  /** Beside the body: `:::else` and `:::next`. */
  readonly side: readonly ContentNode[];
}
