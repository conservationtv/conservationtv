import { z } from 'zod';

export const WindowSchema = z.object({
  requests: z.number(),
  serverErrors: z.number(),
  exceptions: z.array(z.object({ message: z.string(), count: z.number() })),
  p95: z.number().nullable()
});
export type Window = z.output<typeof WindowSchema>;

export const ServiceHealthSchema = z.object({
  service: z.string(),
  before: WindowSchema,
  after: WindowSchema,
  newExceptions: z.array(z.string()),
  explore: z.url()
});
export type ServiceHealth = z.output<typeof ServiceHealthSchema>;

export const DeploySchema = z.object({
  environment: z.string(),
  workflow: z.string().nullable(),
  sha: z.string(),
  state: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  url: z.url().nullable(),
  /** Null when Grafana isn't set up; empty when no service of the environment sends traces. */
  health: z.array(ServiceHealthSchema).nullable()
});
export type Deploy = z.output<typeof DeploySchema>;

export const DeploysSchema = z.object({
  mergeSha: z.string().nullable(),
  deploys: z.array(DeploySchema)
});
export type Deploys = z.output<typeof DeploysSchema>;
