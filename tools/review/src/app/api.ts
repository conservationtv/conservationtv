import { queryOptions, type QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import {
  SessionSchema,
  type AgentRequest,
  type CommentAgentRequest,
  type CommentRequest,
  type LineCommentRequest,
  type MergeRequest,
  type ResolveRequest,
  type ReviewRequest
} from '../shared/actions.ts';
import { CALLS_FILE, CALLS_REPORT, CallsReportSchema } from '@conservationtv/runner/calls';
import {
  GUIDE_FILE,
  GUIDE_REPORT,
  GuideNotesSchema,
  GuideReportSchema,
  NOTES_FILE
} from '@conservationtv/runner/guide';
import { RunResultsSchema } from '@conservationtv/runner/results';
import { SCENARIOS_FILE, SCENARIOS_REPORT, ScenarioReportSchema } from '@conservationtv/runner/scenarios';
import { DeploysSchema } from '../shared/deploys.ts';
import { OperationDocsSchema } from '@conservationtv/runner/operation-docs';
import { ApiErrorSchema, PullListSchema, ReviewSchema } from '../shared/review.ts';

/** The API's own explanation of a failure, else its status. */
async function failure(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null);
  return new Error(ApiErrorSchema.safeParse(body).data?.error ?? `The API answered ${response.status}.`);
}

async function load<T extends z.ZodType>(path: string, schema: T, headers?: HeadersInit): Promise<z.output<T>> {
  const response = await fetch(path, { headers });
  if (!response.ok) throw await failure(response);
  return schema.parse(await response.json());
}

/** Who is signed in, if anyone, and whether signing in is set up at all. */
export const sessionQuery = queryOptions({
  queryKey: ['session'] as const,
  queryFn: () => load('/api/auth/session', SessionSchema),
  staleTime: Infinity
});

/** What a change sends: nothing, for signing out. */
type ActionBody =
  | MergeRequest
  | CommentRequest
  | LineCommentRequest
  | ReviewRequest
  | ResolveRequest
  | AgentRequest
  | CommentAgentRequest;

/** A change made on GitHub as the signed-in reviewer. */
export async function send(path: string, body?: ActionBody): Promise<void> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) throw await failure(response);
}

/** The pull request read again straight after a change, past the Worker's few seconds of cache, so the change shows. */
export async function refreshReview(queryClient: QueryClient, number: number): Promise<void> {
  const review = await load(`/api/pulls/${number}`, ReviewSchema, { 'x-review-fresh': '1' });
  queryClient.setQueryData(pullQueries.review(number).queryKey, review);
}

export const pullQueries = {
  list: () => queryOptions({ queryKey: ['pulls'] as const, queryFn: () => load('/api/pulls', PullListSchema) }),
  review: (number: number) =>
    queryOptions({
      queryKey: ['pulls', number] as const,
      queryFn: () => load(`/api/pulls/${number}`, ReviewSchema),
      // Checks, comments and mergeability move while the page is open.
      refetchInterval: 60_000
    }),
  /** One operation as documentation, both sides of it: fetched when its page is opened. */
  operation: (number: number, document: string, operation: string) =>
    queryOptions({
      queryKey: ['pulls', number, 'operations', document, operation] as const,
      queryFn: () =>
        load(
          `/api/pulls/${number}/operations/${encodeURIComponent(operation)}?document=${encodeURIComponent(document)}`,
          OperationDocsSchema
        )
    })
};

/** The signoff runs uploaded for a commit (tools/runner): what each found, and why it failed. */
export const resultsQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha] as const,
    queryFn: () => load(`/api/results/${sha}`, RunResultsSchema),
    refetchInterval: 60_000
  });

/** The runner's calls report at a commit (tools/runner), or null when none was uploaded: topics then go by file. */
export const callsQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha, CALLS_REPORT] as const,
    queryFn: async () => {
      const response = await fetch(`/api/results/${sha}/${CALLS_REPORT}/${CALLS_FILE}`);
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(response);
      return CallsReportSchema.parse(await response.json());
    },
    staleTime: Infinity
  });

/** A file of the guide report at a commit (tools/runner), or null when none was uploaded. */
async function guideFile<T extends z.ZodType>(sha: string, file: string, schema: T): Promise<z.output<T> | null> {
  const response = await fetch(`/api/results/${sha}/${GUIDE_REPORT}/${file}`);
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response);
  return schema.parse(await response.json());
}

/** The runner's guide at a commit: the pull request a page per project, each in stages; null when none was made. */
export const guideQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha, GUIDE_REPORT] as const,
    queryFn: () => guideFile(sha, GUIDE_FILE, GuideReportSchema),
    staleTime: Infinity
  });

/** A file the guide report uploaded beside it at a commit, such as a screen's shot, by its path in the report. */
export function guideFileUrl(sha: string, file: string): string {
  return `/api/results/${sha}/${GUIDE_REPORT}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

/** What an agent wrote about the guide at a commit; null when none was asked to. */
export const notesQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha, GUIDE_REPORT, 'notes'] as const,
    queryFn: () => guideFile(sha, NOTES_FILE, GuideNotesSchema),
    staleTime: Infinity
  });

/** Where a merged pull request went, and how each traced service did around it. */
export const deploysQuery = (number: number) =>
  queryOptions({
    queryKey: ['pulls', number, 'deploys'] as const,
    queryFn: () => load(`/api/pulls/${number}/deploys`, DeploysSchema),
    refetchInterval: 5 * 60_000
  });

/** The scenarios report at a commit (tools/runner): every shot, compared with the merge base; null when none was made. */
export const scenariosQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha, SCENARIOS_REPORT] as const,
    queryFn: async () => {
      const response = await fetch(`/api/results/${sha}/${SCENARIOS_REPORT}/${SCENARIOS_FILE}`);
      if (response.status === 404) return null;
      if (!response.ok) throw await failure(response);
      return ScenarioReportSchema.parse(await response.json());
    },
    staleTime: Infinity
  });

/** An image of the scenarios report at a commit, by its path in the report. */
export function scenarioFile(sha: string, file: string): string {
  return `/api/results/${sha}/${SCENARIOS_REPORT}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

/** A run's log, as uploaded. */
export const logQuery = (sha: string, signoff: string) =>
  queryOptions({
    queryKey: ['results', sha, signoff, 'log'] as const,
    queryFn: async () => {
      const response = await fetch(`/api/results/${sha}/${signoff}/log.txt`);
      if (!response.ok) throw new Error(`No log was uploaded for ${signoff} at ${sha.slice(0, 7)}.`);
      return response.text();
    }
  });

/** A file as committed. Commits never change, so a file is fetched once. */
export async function rawFile(sha: string, path: string): Promise<string> {
  const response = await fetch(`/api/raw/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`);
  if (!response.ok) throw new Error(`Could not read ${path} at ${sha.slice(0, 7)}.`);
  return response.text();
}
