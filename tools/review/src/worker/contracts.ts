import {
  compatibilityChanges,
  contractsOf,
  ReleaseDocumentSchema,
  type ReleaseDocument
} from '@conservationtv/versioned-api/contracts/compare';
import { locate } from '@conservationtv/runner/operation-docs';
import type { ContractChange, ReviewFile } from '../shared/review.ts';
import { GitHubError, useGitHub } from './github.ts';

const DOCUMENT = /\/contracts\/openapi\.json$/;

export async function documentAt(sha: string, path: string): Promise<ReleaseDocument> {
  const github = useGitHub();
  const text = await github.raw(sha, path);
  return ReleaseDocumentSchema.parse(JSON.parse(text));
}

/** A document that may not exist at a commit, such as an API's before it was first generated: empty there. */
export async function documentOrEmpty(sha: string, path: string): Promise<ReleaseDocument> {
  try {
    return await documentAt(sha, path);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return {};
    throw error;
  }
}

/**
 * Each API document's operation contracts, compared as the `contracts` check compares them: a new operation version
 * is added; a changed or removed one breaks clients that already require it.
 */
async function documentChanges(file: ReviewFile, mergeBaseSha: string, headSha: string): Promise<ContractChange[]> {
  const previous = file.status === 'added' ? {} : await documentAt(mergeBaseSha, file.previousPath ?? file.path);
  const current = file.status === 'removed' ? {} : await documentAt(headSha, file.path);
  const before = contractsOf(previous);
  const added = [...contractsOf(current).keys()]
    .filter(operation => !before.has(operation))
    .map(operation => ({ operation, kind: 'added' as const }));
  const changes = [...compatibilityChanges(previous, current), ...added];
  return changes
    .map(change => {
      // Described by whichever document still has it: the old one, for a removed operation.
      const located = locate([current, previous], change.operation);
      return {
        document: file.path,
        ...change,
        method: located?.method ?? '',
        path: located?.path ?? '',
        summary: located?.operation.summary ?? null,
        description: located?.operation.description ?? null
      };
    })
    .toSorted((a, b) => a.operation.localeCompare(b.operation));
}

export async function contractChanges(
  files: readonly ReviewFile[],
  mergeBaseSha: string,
  headSha: string
): Promise<ContractChange[]> {
  const documents = files.filter(file => DOCUMENT.test(file.path));
  const changes = await Promise.all(documents.map(file => documentChanges(file, mergeBaseSha, headSha)));
  return changes.flat();
}
