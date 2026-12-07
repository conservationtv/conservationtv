import type { ESTree, SourceCode } from '@oxlint/plugins';

export type Comment = ESTree.Comment;

export type CommentKind =
  | 'licence'
  | 'directive'
  | 'kept'
  | 'suppression'
  | 'todo'
  | 'decoration'
  | 'commented-code'
  | 'link'
  | 'prose';

export type Paragraph = { kind: CommentKind; comments: Comment[]; text: string };

const licence = /\b(?:copyright|licen[cs]e[ds]?|SPDX-License-Identifier)\b/iu;
const directive =
  /^(?:prettier-ignore|oxfmt-ignore|biome-ignore|@ts-check\b|@jsx\w*\b|[#@]__(?:PURE|NO_SIDE_EFFECTS)__|@vite-ignore|webpack[A-Z]\w*:|(?:istanbul|c8|v8) ignore|@refresh\b|globals?\s|eslint-env\b|@(?:vitest|jest)-environment\b|@license\b|@preserve\b|<reference\s|<amd-module\b)/u;
const suppression = /^(?:(?:eslint|oxlint)-(?:disable|enable)(?:-next-line|-line)?\b|@ts-(?:ignore|expect-error|nocheck)\b)/u;
const todo = /\b(?:TODO|FIXME|HACK|XXX)\b/u;
const region = /^#?(?:end)?region\b/iu;
const ruler = /^[-=*#~_/\\+<>.]{3,}.*[-=*#~_/\\+<>.]{3,}$/u;
const constraintLink =
  /https?:\/\/(?:github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d+|(?:www\.)?rfc-editor\.org\/|datatracker\.ietf\.org\/|tools\.ietf\.org\/|crbug\.com\/|bugs\.\S+|bugzilla\.\S+|issues\.chromium\.org\/|(?:www\.)?w3\.org\/|\S*\.spec\.whatwg\.org\/|tc39\.es\/)\S*/u;
const anyUrl = /https?:\/\/\S+/gu;
const proseRun = /[\p{L}'’]+ [\p{L}'’]+ [\p{L}'’]+/u;

const strongCode = [
  /^(?:import|export)\s.+\sfrom\s+['"]/u,
  /^(?:const|let|var)\s+[\w${[]+[^=]*=\s*\S/u,
  /^(?:await\s+)?[\w$][\w$.]*(?:<[^>]*>)?\(.*\)[;,]?$/u,
  /^(?:if|for|while|switch)\s*\(.*\)\s*\{?$/u,
  /^\}?\s*(?:else|catch|finally)\b.*\{$/u,
  /^<\/?[A-Z][\w.]*(?:\s[^>]*)?\/?>$/u,
  /^[)\]}]+[;,)]*$/u
];

/** The comment's words, without `//`, `/*` or the `*` that starts each JSDoc line. */
export function textOf(comment: Comment): string {
  if (comment.type === 'Line') return comment.value.replace(/^\/\s*/u, '').trim();
  return comment.value
    .split('\n')
    .map(line => line.replace(/^\s*\*?\s?/u, ''))
    .join('\n')
    .replace(/^\*\s*/u, '')
    .trim();
}

/** True when only whitespace comes before the comment on its first line. */
export function startsLine(sourceCode: SourceCode, comment: Comment): boolean {
  const lineStart = sourceCode.text.lastIndexOf('\n', comment.start - 1) + 1;
  return sourceCode.text.slice(lineStart, comment.start).trim() === '';
}

function isCodeLine(line: string): boolean {
  if (strongCode.some(pattern => pattern.test(line))) return true;
  return /[;{}]$/u.test(line) && !proseRun.test(line);
}

function isCommentedOutCode(text: string): boolean {
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
  return lines.length > 0 && lines.every(isCodeLine);
}

function isLinkOnly(text: string): boolean {
  if (!constraintLink.test(text)) return false;
  const words = text.replace(anyUrl, ' ').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length <= 12;
}

function isFileHeader(sourceCode: SourceCode, comment: Comment): boolean {
  const first = sourceCode.ast.body[0];
  return first === undefined || comment.end <= first.start;
}

/** What a single comment is on its own, or `null` when only its paragraph can say. */
function lineKind(sourceCode: SourceCode, comment: Comment, text: string): CommentKind | null {
  if (comment.type === 'Shebang') return 'directive';
  if (isFileHeader(sourceCode, comment) && licence.test(text)) return 'licence';
  if (directive.test(text)) return 'directive';
  if (suppression.test(text)) return 'suppression';
  if (todo.test(text)) return 'todo';
  if (region.test(text) || ruler.test(text)) return 'decoration';
  return null;
}

function paragraphKind(text: string, keep: readonly RegExp[]): CommentKind {
  if (keep.some(pattern => pattern.test(text))) return 'kept';
  if (!/[\p{L}\p{N}]/u.test(text)) return 'decoration';
  if (isCommentedOutCode(text)) return 'commented-code';
  if (isLinkOnly(text)) return 'link';
  return 'prose';
}

/**
 * The file's comments as paragraphs: each run of whole-line `//` comments on consecutive lines is one, starting with
 * the `//` comment ending the line before when its sentence carries on into them. Every other comment, or one that is
 * a directive, suppression, TODO or ruler, stands alone. A paragraph matching a `keep`
 * pattern anywhere is kept whole.
 */
export function paragraphsOf(sourceCode: SourceCode, keep: readonly RegExp[]): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let open: { comments: Comment[]; texts: string[]; endLine: number } | null = null;
  const close = () => {
    if (open === null) return;
    const text = open.texts.join('\n');
    paragraphs.push({ kind: paragraphKind(text, keep), comments: open.comments, text });
    open = null;
  };
  for (const comment of sourceCode.getAllComments()) {
    const text = textOf(comment);
    const kind = lineKind(sourceCode, comment, text);
    const loc = sourceCode.getLoc(comment);
    const joinable = kind === null && comment.type === 'Line' && startsLine(sourceCode, comment);
    if (joinable && open !== null && loc.start.line === open.endLine + 1) {
      open.comments.push(comment);
      open.texts.push(text);
      open.endLine = loc.end.line;
      continue;
    }
    close();
    const continues = comment.type === 'Line' && !/[.!?]$/u.test(text);
    if (kind !== null) paragraphs.push({ kind, comments: [comment], text });
    else if (joinable || continues) open = { comments: [comment], texts: [text], endLine: loc.end.line };
    else paragraphs.push({ kind: paragraphKind(text, keep), comments: [comment], text });
  }
  close();
  return paragraphs;
}
