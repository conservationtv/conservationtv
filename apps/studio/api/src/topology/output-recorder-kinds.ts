export const OUTPUT_RECORDER_KINDS = ['obs'] as const;
export type OutputRecorderKind = (typeof OUTPUT_RECORDER_KINDS)[number];

export const OUTPUT_CONTROLS = ['show', 'external'] as const;
export type OutputControl = (typeof OUTPUT_CONTROLS)[number];
