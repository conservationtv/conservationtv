import type { Option } from './choices.ts';
import type { Quality } from './view.ts';

// The rendering qualities a camera can be drawn at, for the app's choice and each camera's own.

export const QUALITIES: Option<Quality>[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'performance', label: 'Performance' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'high', label: 'High' },
  { value: 'ultra', label: 'Ultra' }
];

const LABELS = {
  auto: 'Auto',
  performance: 'Performance',
  balanced: 'Balanced',
  high: 'High',
  ultra: 'Ultra'
} satisfies Record<Quality, string>;

export const qualityLabel = (quality: Quality): string => LABELS[quality];

/** What each quality does, in a line. */
export const QUALITY_HINTS = {
  auto: 'Adjusts GPU blur to the frame budget. Uses detailed assets when available.',
  performance: 'Standard assets and lower-cost lens blur during motion. Refines the image when still.',
  balanced: 'Standard assets with smoother GPU blur and animated layers.',
  high: 'Detailed assets and full-resolution GPU blur. Uses more memory.',
  ultra: 'Four samples per background pixel and up to 128 blur samples. Highest GPU cost.'
} satisfies Record<Quality, string>;
