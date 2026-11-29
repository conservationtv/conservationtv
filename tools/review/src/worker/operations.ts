import { operationSide, type OperationDocs } from '@conservationtv/runner/operation-docs';
import { documentOrEmpty } from './contracts.ts';
import { CompareSchema, PullDetailSchema, useGitHub } from './github.ts';

/** One operation of one API document, where the pull request's head branch left its base and at its head. */
export async function operationDocs(number: number, document: string, operation: string): Promise<OperationDocs> {
  const github = useGitHub();
  const pull = await github.api(`pulls/${number}`, PullDetailSchema, 'live');
  const compare = await github.api(`compare/${pull.base.sha}...${pull.head.sha}`, CompareSchema, 'immutable');
  const [previous, current] = await Promise.all([
    documentOrEmpty(compare.merge_base_commit.sha, document),
    documentOrEmpty(pull.head.sha, document)
  ]);
  return { before: operationSide(previous, operation), after: operationSide(current, operation) };
}
