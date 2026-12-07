import { z } from 'zod';

export const SCENARIOS_REPORT = 'scenarios';
export const SCENARIOS_FILE = 'report.json';

export const ShotDifferenceSchema = z.object({
  baselineFile: z.string().nullable(),
  baselineThumb: z.string().nullable(),
  diffFile: z.string().nullable(),
  diffThumb: z.string().nullable(),
  pixels: z.number(),
  ratio: z.number(),
  moved: z.number().default(0),
  sizeChanged: z.boolean(),
  text: z
    .object({ added: z.array(z.string()), removed: z.array(z.string()) })
    .nullable()
    .default(null)
});
export type ShotDifference = z.output<typeof ShotDifferenceSchema>;

export const ScenarioShotSchema = z.object({
  key: z.string(),
  scenario: z.string(),
  page: z.string(),
  pageTitle: z.string(),
  path: z.string(),
  theme: z.string(),
  viewport: z.string(),
  file: z.string(),
  thumb: z.string(),
  redirectedTo: z.string().nullable(),
  settled: z.boolean(),
  consoleErrors: z.array(z.string()),
  pageErrors: z.array(z.string()),
  apiFailures: z.array(z.string()),
  errorBoundary: z.boolean(),
  overflow: z.boolean(),
  order: z.number(),
  difference: ShotDifferenceSchema.nullable(),
  issues: z.array(z.string()),
  expected: z.array(z.string())
});
export type ScenarioShot = z.output<typeof ScenarioShotSchema>;

export const ScenarioInfoSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  incidents: z.array(z.string()),
  counts: z.record(z.string(), z.number()),
  faults: z.array(z.string())
});
export type ScenarioInfo = z.output<typeof ScenarioInfoSchema>;

export const ScenarioReportSchema = z.object({
  label: z.string(),
  createdAt: z.string(),
  git: z.object({ branch: z.string(), commit: z.string(), dirty: z.boolean() }),
  baseline: z.object({ label: z.string(), commit: z.string() }).nullable(),
  scenarios: z.array(ScenarioInfoSchema),
  shots: z.array(ScenarioShotSchema),
  removed: z.array(z.string())
});
export type ScenarioReport = z.output<typeof ScenarioReportSchema>;
