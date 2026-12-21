import type { SetupStep } from '@/queries/organisations';

// The steps of getting started as the page lists them, in the order the API keeps them
// (apps/studio/api/src/organisations/setup-steps.ts).

export interface GetStartedStep {
  step: SetupStep;
  title: string;
}

export const GET_STARTED_STEPS: readonly GetStartedStep[] = [
  { step: 'connector', title: 'Set up a connector' },
  { step: 'cameras', title: 'Set up cameras' },
  { step: 'channels', title: 'Connect channels' },
  { step: 'layout', title: 'Layout and branding' },
  { step: 'publishing', title: 'Publishing' }
];

/** Where `step` is among the steps: 0 for the first. */
export function indexOfStep(step: SetupStep): number {
  return GET_STARTED_STEPS.findIndex(candidate => candidate.step === step);
}

/** The step after `step`, or none after the last. */
export function stepAfter(step: SetupStep): SetupStep | undefined {
  return GET_STARTED_STEPS[indexOfStep(step) + 1]?.step;
}
