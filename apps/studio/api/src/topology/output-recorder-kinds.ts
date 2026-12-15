/** The kinds of output recorder: `obs`, OBS recording the programme alongside streaming it. */
export const OUTPUT_RECORDER_KINDS = ['obs'] as const;
export type OutputRecorderKind = (typeof OUTPUT_RECORDER_KINDS)[number];

/** How an output's scenes are driven: by the show it follows, or by something outside the studio altogether. */
export const OUTPUT_CONTROLS = ['show', 'external'] as const;
export type OutputControl = (typeof OUTPUT_CONTROLS)[number];

/**
 * What draws an output's programme: `obs`, OBS, driven by its scenes, or `native`, vignette's experimental native
 * runtime (vignette#49/#52), which renders the show itself without OBS. Only an output that follows a show can be
 * `native`: an externally controlled one is driven through OBS.
 */
export const OUTPUT_RENDERERS = ['obs', 'native'] as const;
export type OutputRenderer = (typeof OUTPUT_RENDERERS)[number];
