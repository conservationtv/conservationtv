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

async function failure(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null);
  return new Error(ApiErrorSchema.safeParse(body).data?.error ?? `The API answered ${response.status}.`);
}

async function load<T extends z.ZodType>(path: string, schema: T, headers?: HeadersInit): Promise<z.output<T>> {
  const response = await fetch(path, { headers });
  if (!response.ok) throw await failure(response);
  return schema.parse(await response.json());
}

export const sessionQuery = queryOptions({
  queryKey: ['session'] as const,
  queryFn: () => load('/api/auth/session', SessionSchema),
  staleTime: Infinity
});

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
      refetchInterval: 60_000
    }),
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

export function guideFileUrl(sha: string, file: string): string {
  return `/api/results/${sha}/${GUIDE_REPORT}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

export const notesQuery = (sha: string) =>
  queryOptions({
    queryKey: ['results', sha, GUIDE_REPORT, 'notes'] as const,
    queryFn: () => guideFile(sha, NOTES_FILE, GuideNotesSchema),
    staleTime: Infinity
  });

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

export function scenarioFile(sha: string, file: string): string {
  return `/api/results/${sha}/${SCENARIOS_REPORT}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

export const logQuery = (sha: string, signoff: string) =>
  queryOptions({
    queryKey: ['results', sha, signoff, 'log'] as const,
    queryFn: async () => {
      const response = await fetch(`/api/results/${sha}/${signoff}/log.txt`);
      if (!response.ok) throw new Error(`No log was uploaded for ${signoff} at ${sha.slice(0, 7)}.`);
      return response.text();
    }
  });

export async function rawFile(sha: string, path: string): Promise<string> {
  const response = await fetch(`/api/raw/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`);
  if (!response.ok) throw new Error(`Could not read ${path} at ${sha.slice(0, 7)}.`);
  return response.text();
}
