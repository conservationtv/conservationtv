import type { Blockquote, Heading, Link, List, ListItem, Node, Paragraph, PhrasingContent, RootContent } from 'mdast';
import type { ContainerDirective } from 'mdast-util-directive';
import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { splitFrontmatter } from './frontmatter.ts';
import type { ContentDocument, ContentNode, ContentPartOf, ContentText, Layout, PartName, PartProps } from './parts.ts';

// Markdown to parts, at build time. The syntax is CommonMark with GFM, plus:
//
//   frontmatter            description (required), category, checked, layout, order
//   # Title                the document's title; exactly one, first
//   > summary              the blockquote straight after the title
//   ## Heading {#id}       a step, fold or section, by the frontmatter's layout; the id defaults to the heading's slug
//   ### Heading {#id}      a sub-step of the ## above it
//   the first paragraph    under a heading introduces it (Intro)
//   - text                 a plain item; `- ! text` a watch-out; `- -> text` an aside
//   1. text                an instruction in order
//   [[term]], [[term|text]] a glossary link: the term is an anchor in the glossary document
//   [text](other#anchor)   a link to another document by its id, checked to exist
//   ::::choose + :::option[Title]   choice cards: a fit line, a list, and a final link
//   :::sources, :::checklist, :::else, :::next   at the top level only
//
// Anything else (raw HTML, images, tables, other directives, deeper headings) fails the build with its line, so a
// document can only be made of the parts the app has components for.

/** A link to check once every document has compiled: the document must exist, and the anchor be in it. */
export interface Reference {
  readonly document: string;
  readonly anchor: string | null;
  readonly where: string;
}

export interface ReadDocument {
  readonly document: ContentDocument;
  readonly anchors: ReadonlySet<string>;
  readonly references: readonly Reference[];
}

export interface ReadOptions {
  readonly source: string;
  readonly filePath: string;
  readonly id: string;
  /** Where documents live in the app: `/docs`. */
  readonly base: string;
}

/** The glossary document's id; `[[term]]` links to its anchors. */
export const GLOSSARY_ID = 'glossary';

interface Reader {
  /** The body after the frontmatter, which positions are offsets into. */
  readonly body: string;
  readonly filePath: string;
  readonly lineOffset: number;
  readonly id: string;
  readonly base: string;
  readonly anchors: Set<string>;
  readonly references: Reference[];
}

interface Section {
  readonly id: string;
  readonly title: readonly ContentNode[];
  readonly content: RootContent[];
  readonly subs: Section[];
}

const TOP_LEVEL_DIRECTIVES = new Set(['sources', 'checklist', 'else', 'next']);
const HEADING_ID = /\s*\{#([a-z0-9][a-z0-9-]*)\}\s*$/;
const GLOSSARY_TERM = /\[\[([a-z0-9][a-z0-9-]*)(?:\|([^\]]+))?\]\]/g;
const EXTERNAL = /^(?:https?:|mailto:)/;

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkDirective);

function part<Name extends PartName>(
  name: Name,
  props: PartProps[Name],
  children: readonly ContentNode[]
): ContentPartOf<Name> {
  return { part: name, props, children };
}

function text(value: string): ContentText {
  return { text: value };
}

function where(reader: Reader, node: Node): string {
  const start = node.position?.start;
  if (!start) return reader.filePath;
  return `${reader.filePath}:${start.line + reader.lineOffset}:${start.column}`;
}

/** The text a node was parsed from. */
function sourceOf(reader: Reader, node: Node): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return fail(reader, node, 'this text has no position to read it from');
  return reader.body.slice(start, end);
}

function fail(reader: Reader, node: Node, message: string): never {
  throw new Error(`${where(reader, node)}: ${message}`);
}

/** The text of compiled parts, for titles. */
export function textOf(nodes: readonly ContentNode[]): string {
  return nodes.map(node => ('text' in node ? node.text : textOf(node.children))).join('');
}

function slug(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function claimAnchor(reader: Reader, node: Node, id: string): string {
  if (!id) fail(reader, node, 'this heading has no text to make an id from; give it one with {#id}');
  if (reader.anchors.has(id))
    fail(reader, node, `the id "${id}" is already used in this document; give one {#another}`);
  reader.anchors.add(id);
  return id;
}

/** Text, with `[[term]]` and `[[term|text]]` made into glossary links. */
function readText(reader: Reader, node: Node, value: string): ContentNode[] {
  const nodes: ContentNode[] = [];
  let cursor = 0;
  for (const match of value.matchAll(GLOSSARY_TERM)) {
    const [whole, term = '', label] = match;
    if (match.index > cursor) nodes.push(text(value.slice(cursor, match.index)));
    reader.references.push({ document: GLOSSARY_ID, anchor: term, where: where(reader, node) });
    const to = `${reader.base}/${GLOSSARY_ID}#${term}`;
    nodes.push(part('GlossaryTerm', { term, to }, [text(label ?? term)]));
    cursor = match.index + whole.length;
  }
  if (cursor < value.length) nodes.push(text(value.slice(cursor)));
  return nodes;
}

/**
 * A link out of the app stays as it is. Anything else names a document by its id, optionally with an anchor
 * (`power#usb-c`), or an anchor in this one (`#hub-at-home`); each is recorded to be checked once all have compiled.
 */
function readLink(reader: Reader, node: Link): ContentNode {
  const children = readPhrasing(reader, node.children);
  if (EXTERNAL.test(node.url)) return part('ExternalLink', { href: node.url }, children);
  if (/^[a-z][a-z0-9+.-]*:/i.test(node.url))
    fail(reader, node, `links go to https:, mailto: or a document, not ${node.url}`);

  const [path = '', anchor = null] = node.url.split('#');
  const document = path
    .replace(/^\.\//, '')
    .replace(new RegExp(`^${reader.base}/`), '')
    .replace(/\.md$/, '');
  reader.references.push({ document: document || reader.id, anchor, where: where(reader, node) });
  if (!document) return part('Link', { to: `#${anchor}` }, children);
  const to = `${reader.base}/${document}${anchor ? `#${anchor}` : ''}`;
  return part('Link', { to }, children);
}

/** One inline node: the formatting the vocabulary has a part for, and nothing else. */
function readInline(reader: Reader, node: PhrasingContent): ContentNode[] {
  switch (node.type) {
    case 'text':
      return readText(reader, node, node.value);
    case 'strong':
      return [part('Strong', {}, readPhrasing(reader, node.children))];
    case 'emphasis':
      return [part('Emphasis', {}, readPhrasing(reader, node.children))];
    case 'inlineCode':
      return [part('Code', {}, [text(node.value)])];
    case 'break':
      return [part('Break', {}, [])];
    case 'link':
      return [readLink(reader, node)];
    case 'textDirective':
      // No part is written as an inline directive, so `:name` is text that happens to look like one: a time, 10:30.
      return readText(reader, node, sourceOf(reader, node));
    default:
      return fail(reader, node, `${node.type} is not part of the document syntax`);
  }
}

/** Inline content, with neighbouring runs of text joined into one. */
function readPhrasing(reader: Reader, nodes: readonly PhrasingContent[]): ContentNode[] {
  const result: ContentNode[] = [];
  for (const read of nodes.flatMap(node => readInline(reader, node))) {
    const last = result.at(-1);
    if (last && 'text' in last && 'text' in read) result[result.length - 1] = text(last.text + read.text);
    else result.push(read);
  }
  return result;
}

/** A paragraph that is really a directive written without its brackets, which remark leaves as text. */
function isLooseDirective(paragraph: Paragraph): boolean {
  const first = paragraph.children[0];
  return first?.type === 'text' && /^:{3,}/.test(first.value);
}

function readParagraph(reader: Reader, paragraph: Paragraph, name: 'Intro' | 'Paragraph'): ContentNode {
  if (isLooseDirective(paragraph)) {
    fail(reader, paragraph, 'this reads as a directive but is text: a title goes in brackets, :::option[Title]');
  }
  return part(name, {}, readPhrasing(reader, paragraph.children));
}

interface ItemStart {
  readonly name: 'Pick' | 'WatchOut' | 'Aside';
  readonly children: ContentNode[];
}

/** An item's kind from how its first line starts (`! ` or `-> `), and that line without the marker. */
function readItemStart(reader: Reader, paragraph: Paragraph): ItemStart {
  const [first, ...rest] = paragraph.children;
  const markers = [
    { marker: '! ', name: 'WatchOut' },
    { marker: '-> ', name: 'Aside' }
  ] as const;
  const marked = first?.type === 'text' ? markers.find(({ marker }) => first.value.startsWith(marker)) : undefined;
  if (!marked || first?.type !== 'text') return { name: 'Pick', children: readPhrasing(reader, paragraph.children) };
  const remainder: PhrasingContent = { ...first, value: first.value.slice(marked.marker.length) };
  return { name: marked.name, children: readPhrasing(reader, [remainder, ...rest]) };
}

/**
 * A list item: its first paragraph says what kind of item it is; nested lists follow it, and further paragraphs of a
 * loose list become paragraphs. A numbered item can't be a watch-out: that goes in a list under it.
 */
function readItem(reader: Reader, item: ListItem, ordered: boolean): ContentNode {
  const [first, ...rest] = item.children;
  if (first?.type !== 'paragraph') fail(reader, item, 'a list item starts with a line of text');
  const start = readItemStart(reader, first);
  if (ordered && start.name !== 'Pick') {
    fail(reader, item, 'a watch-out or aside in a numbered list goes in a list under its step: "   - ! …"');
  }
  const more = rest.map(child => readBlock(reader, child, false));
  return part(ordered ? 'OrderedPick' : start.name, {}, [...start.children, ...more]);
}

function readList(reader: Reader, list: List): ContentNode {
  const ordered = list.ordered === true;
  const items = list.children.map(item => readItem(reader, item, ordered));
  return part(ordered ? 'OrderedPicks' : 'Picks', {}, items);
}

/** A directive's `[label]`, which remark gives as a first paragraph marked as the label. */
function directiveLabel(directive: ContainerDirective): Paragraph | undefined {
  const first = directive.children[0];
  return first?.type === 'paragraph' && first.data?.directiveLabel ? first : undefined;
}

function checkPlainDirective(reader: Reader, directive: ContainerDirective): void {
  if (Object.keys(directive.attributes ?? {}).length > 0)
    fail(reader, directive, `:::${directive.name} takes no {attributes}`);
  if (directiveLabel(directive)) fail(reader, directive, `:::${directive.name} takes no [label]`);
}

/** The last paragraph of an option, when it is just a link to a document: the option's way on. */
function choiceLink(reader: Reader, paragraph: Paragraph): ContentNode | undefined {
  const [only] = paragraph.children;
  if (paragraph.children.length !== 1 || only?.type !== 'link') return undefined;
  const link = readLink(reader, only);
  if ('text' in link || link.part !== 'Link') fail(reader, only, "an option's link goes to a document or a heading");
  return part('ChoiceLink', link.props, link.children);
}

/**
 * One option of `::::choose`: its [Title], then a line saying when it fits, its watch-outs as a list, and last, on its
 * own, the link that follows it up.
 */
function readOption(reader: Reader, option: RootContent): ContentNode {
  if (option.type !== 'containerDirective' || option.name !== 'option') {
    fail(reader, option, '::::choose holds only :::option[Title] blocks');
  }
  const label = directiveLabel(option);
  if (!label) fail(reader, option, ':::option needs its title in brackets: :::option[Title]');
  const body = option.children.slice(1);
  const parts = body.map((child, index) => {
    // Only the last paragraph can be the option's link; other paragraphs and the lists read as they do anywhere.
    const isLast = index === body.length - 1;
    const link = isLast && child.type === 'paragraph' ? choiceLink(reader, child) : undefined;
    if (link) return link;
    if (child.type === 'paragraph') return readParagraph(reader, child, 'Paragraph');
    return readBlock(reader, child, false);
  });
  const fitted = parts.map(node =>
    'part' in node && node.part === 'Paragraph' ? part('ChoiceFit', {}, node.children) : node
  );
  return part('Choice', {}, [part('ChoiceTitle', {}, readPhrasing(reader, label.children)), ...fitted]);
}

function readDirective(reader: Reader, directive: ContainerDirective): ContentNode {
  if (directive.name === 'choose') {
    checkPlainDirective(reader, directive);
    return part(
      'Choices',
      {},
      directive.children.map(child => readOption(reader, child))
    );
  }
  if (TOP_LEVEL_DIRECTIVES.has(directive.name)) {
    fail(reader, directive, `:::${directive.name} goes at the top level of the document, not inside another block`);
  }
  return fail(reader, directive, `:::${directive.name} is not part of the document syntax`);
}

/** A block inside a section, an item or a choice. The first paragraph under a heading introduces it. */
function readBlock(reader: Reader, node: RootContent, afterHeading: boolean): ContentNode {
  switch (node.type) {
    case 'paragraph':
      return readParagraph(reader, node, afterHeading ? 'Intro' : 'Paragraph');
    case 'list':
      return readList(reader, node);
    case 'containerDirective':
      return readDirective(reader, node);
    case 'code':
      return part('CodeBlock', { language: node.lang ?? null }, [text(node.value)]);
    case 'heading':
      return fail(reader, node, 'only ## and ### headings go in a document, under its one # title');
    default:
      return fail(reader, node, `${node.type} is not part of the document syntax`);
  }
}

function readBlocks(reader: Reader, nodes: readonly RootContent[]): ContentNode[] {
  return nodes.map((node, index) => readBlock(reader, node, index === 0));
}

/** A heading's text and its id: `{#id}` at its end, or else the slug of its text. */
function readHeading(reader: Reader, heading: Heading): Section {
  const children = [...heading.children];
  const last = children.at(-1);
  const explicit = last?.type === 'text' ? HEADING_ID.exec(last.value) : null;
  if (explicit && last?.type === 'text') {
    children[children.length - 1] = { ...last, value: last.value.slice(0, explicit.index) };
  }
  const title = readPhrasing(reader, children);
  const id = claimAnchor(reader, heading, explicit?.[1] ?? slug(textOf(title)));
  return { id, title, content: [], subs: [] };
}

interface Sectioned {
  readonly lead: RootContent[];
  readonly sections: Section[];
}

/** Where a block that isn't a heading goes: the latest sub-step, else the latest section, else before them all. */
function contentFor(sectioned: Sectioned): RootContent[] {
  const section = sectioned.sections.at(-1);
  if (!section) return sectioned.lead;
  return (section.subs.at(-1) ?? section).content;
}

/** Groups the body under its ## headings, and each ### under the ## before it. */
function sectionBody(reader: Reader, body: readonly RootContent[]): Sectioned {
  const sectioned: Sectioned = { lead: [], sections: [] };
  for (const node of body) {
    // A ## starts a section and a ### a sub-step of the latest; anything else, deeper headings included, is content
    // (deeper headings are refused when it is read); a second # is refused here.
    if (node.type !== 'heading' || node.depth > 3) {
      contentFor(sectioned).push(node);
    } else if (node.depth === 2) {
      sectioned.sections.push(readHeading(reader, node));
    } else if (node.depth === 3) {
      const section = sectioned.sections.at(-1);
      if (!section) fail(reader, node, 'a ### heading goes under a ## heading');
      section.subs.push(readHeading(reader, node));
    } else {
      fail(reader, node, 'a document has one # title, at its top');
    }
  }
  return sectioned;
}

/** The sections as the layout's parts: numbered steps, folds that open, or plain sections. */
function layOut(reader: Reader, sections: readonly Section[], layout: Layout): ContentNode[] {
  if (sections.length === 0) return [];
  const laidOut = sections.map((section, index) => {
    const subs = section.subs.map(sub =>
      part('SubStep', { id: sub.id }, [part('SubStepTitle', {}, sub.title), ...readBlocks(reader, sub.content)])
    );
    const content = [...readBlocks(reader, section.content), ...subs];
    if (layout === 'steps') {
      return part('Step', { id: section.id, number: index + 1 }, [part('StepTitle', {}, section.title), ...content]);
    }
    if (layout === 'folds') {
      return part('Fold', { id: section.id, open: index === 0 }, [part('FoldTitle', {}, section.title), ...content]);
    }
    return part('Section', { id: section.id }, [part('SectionTitle', {}, section.title), ...content]);
  });
  const container = layout === 'steps' ? 'Steps' : layout === 'folds' ? 'Folds' : 'Sections';
  return [part(container, {}, laidOut)];
}

/** A checklist is one plain list, and each item in it one line: there is nothing else for a tick to cover. */
function readChecklist(reader: Reader, directive: ContainerDirective): ContentNode {
  const [list, ...rest] = directive.children;
  if (list?.type !== 'list' || list.ordered || rest.length > 0) {
    fail(reader, directive, ':::checklist holds one "- " list, an item per thing to check');
  }
  const items = list.children.map((item, index) => {
    const [paragraph, ...more] = item.children;
    if (paragraph?.type !== 'paragraph' || more.length > 0) fail(reader, item, 'a checklist item is one line');
    return part('ChecklistItem', { index }, readPhrasing(reader, paragraph.children));
  });
  return part('Checklist', { id: reader.id }, items);
}

/** `:::sources`, `:::checklist`, `:::else` and `:::next`, which the page places itself. */
function readPlaced(reader: Reader, directive: ContainerDirective): ContentNode {
  checkPlainDirective(reader, directive);
  if (directive.name === 'checklist') return readChecklist(reader, directive);
  const children = directive.children.map(child => readBlock(reader, child, false));
  if (directive.name === 'sources') return part('Sources', {}, children);
  return part(directive.name === 'else' ? 'Else' : 'Next', {}, children);
}

function isPlaced(node: RootContent): node is ContainerDirective {
  return node.type === 'containerDirective' && TOP_LEVEL_DIRECTIVES.has(node.name);
}

function readSummary(reader: Reader, quote: Blockquote | undefined): ContentNode[] {
  return (quote?.children ?? []).map(child => {
    if (child.type !== 'paragraph') fail(reader, child, 'the summary is a paragraph or two');
    return readParagraph(reader, child, 'Paragraph');
  });
}

/**
 * Reads one document. Its # title comes first, then optionally the summary as a blockquote; the directives the page
 * places itself are taken out wherever they are, and the rest is the body, grouped under its headings.
 */
export function readDocument({ source, filePath, id, base }: ReadOptions): ReadDocument {
  const { frontmatter, body, lineOffset } = splitFrontmatter(source, filePath);
  const reader: Reader = { body, filePath, lineOffset, id, base, anchors: new Set(), references: [] };
  const root = processor.parse(body);

  const [title, ...afterTitle] = root.children;
  if (title?.type !== 'heading' || title.depth !== 1) fail(reader, title ?? root, 'a document starts with its # title');
  const quote = afterTitle[0]?.type === 'blockquote' ? afterTitle[0] : undefined;
  const rest = quote ? afterTitle.slice(1) : afterTitle;

  const placed = rest.filter(isPlaced).map(directive => readPlaced(reader, directive));
  const sectioned = sectionBody(
    reader,
    rest.filter(node => !isPlaced(node))
  );
  const isSide = (node: ContentNode) => 'part' in node && (node.part === 'Else' || node.part === 'Next');
  const main = [
    ...sectioned.lead.map(node => readBlock(reader, node, false)),
    ...layOut(reader, sectioned.sections, frontmatter.layout),
    ...placed.filter(node => !isSide(node))
  ];

  const document: ContentDocument = {
    id,
    path: `${base}/${id}`,
    title: textOf(readPhrasing(reader, title.children)),
    description: frontmatter.description,
    category: frontmatter.category ?? null,
    checked: frontmatter.checked ?? null,
    order: frontmatter.order,
    layout: frontmatter.layout,
    summary: readSummary(reader, quote),
    main,
    side: placed.filter(isSide)
  };
  return { document, anchors: reader.anchors, references: reader.references };
}
