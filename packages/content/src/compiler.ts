import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ContentDocument, DocumentSummary } from './parts.ts';
import { GLOSSARY_ID, readDocument, type ReadDocument } from './syntax.ts';

// Every document under the content folder, compiled together: a link can only be checked once the document it points
// to has been read. A change to any file compiles them all again, which for a folder of documents is quick.

export interface CompilerOptions {
  /** The content folder, absolute. */
  readonly root: string;
  /** Where documents live in the app: `/docs`. */
  readonly base: string;
}

export interface Compilation {
  /** The documents' files, absolute, for the bundler to watch. */
  readonly files: readonly string[];
  readonly documents: readonly ContentDocument[];
}

/** The `.md` files under the folder, skipping hidden folders and files. */
async function markdownFiles(root: string): Promise<string[]> {
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error(`The content folder is not a directory: ${root}`);
  const entries = await readdir(root, { recursive: true });
  return entries
    .filter(entry => entry.endsWith('.md'))
    .filter(entry => !entry.split(path.sep).some(segment => segment.startsWith('.')))
    .map(entry => path.join(root, entry))
    .toSorted();
}

function idOf(root: string, file: string): string {
  const relative = path.relative(root, file).split(path.sep).join('/');
  const id = relative.replace(/\.md$/, '');
  if (!/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/.test(id)) {
    throw new Error(`${file}: a document's file name is its address, so it uses only a-z, 0-9 and -`);
  }
  return id;
}

/** Every link to a document or anchor goes somewhere that exists; glossary terms are anchors in the glossary. */
function checkReferences(read: readonly ReadDocument[]): void {
  const anchors = new Map(read.map(entry => [entry.document.id, entry.anchors]));
  const problems = read.flatMap(entry =>
    entry.references.flatMap(reference => {
      // A problem for a document that doesn't exist, and for one that does but hasn't the heading.
      const target = anchors.get(reference.document);
      if (!target) {
        const missing = reference.document === GLOSSARY_ID ? 'there is no glossary.md' : 'there is no such document';
        return [`${reference.where}: links to "${reference.document}", but ${missing}`];
      }
      if (reference.anchor !== null && !target.has(reference.anchor)) {
        return [`${reference.where}: links to "${reference.document}#${reference.anchor}", which has no such heading`];
      }
      return [];
    })
  );
  if (problems.length > 0) throw new Error(problems.join('\n'));
}

export async function compileDocuments({ root, base }: CompilerOptions): Promise<Compilation> {
  const files = await markdownFiles(root);
  const read = await Promise.all(
    files.map(async filePath => {
      const source = await readFile(filePath, 'utf8');
      return readDocument({ source, filePath, id: idOf(root, filePath), base });
    })
  );
  checkReferences(read);
  return { files, documents: read.map(entry => entry.document) };
}

/** The listing: every document's summary, in order. */
export function summariesOf(documents: readonly ContentDocument[]): DocumentSummary[] {
  return documents
    .map(({ id, path: documentPath, title, description, category, checked, order }) => ({
      id,
      path: documentPath,
      title,
      description,
      category,
      checked,
      order
    }))
    .toSorted((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

/** The pages to pre-render: each document's path. */
export async function documentPaths(options: CompilerOptions): Promise<string[]> {
  const { documents } = await compileDocuments(options);
  return documents.map(document => document.path);
}
