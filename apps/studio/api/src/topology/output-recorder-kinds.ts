/**
 * The kinds of output recorder: `obs`, the output's renderer recording the programme alongside streaming it (OBS, or
 * the native runtime for a `native` output), as one encode.
 */
export const OUTPUT_RECORDER_KINDS = ['obs'] as const;
export type OutputRecorderKind = (typeof OUTPUT_RECORDER_KINDS)[number];

/** How an output's scenes are driven: by the show it follows, or by something outside the studio altogether. */
export const OUTPUT_CONTROLS = ['show', 'external'] as const;
export type OutputControl = (typeof OUTPUT_CONTROLS)[number];

/**
 * What renders an output's programme: `obs`, an OBS the agent runs, its scenes driven by the show or by something
 * outside the studio; or `native`, vignette's native runtime (experimental), which composites, mixes and encodes the
 * show itself, and so is driven by the show only.
 */
export const OUTPUT_RENDERS = ['obs', 'native'] as const;
export type OutputRender = (typeof OUTPUT_RENDERS)[number];
