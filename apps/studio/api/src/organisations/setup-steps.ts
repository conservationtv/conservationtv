// The steps of getting started, in order: what a new organisation's people do to go from nothing to a show on air.
// Which one they are at is kept on the organisation (`organisation.setup_step`), so getting started picks up where it
// was left, in any browser; the studio works out from the organisation's lists whether each is done.

/**
 * `connector`: a computer that connects cameras, an agent; `cameras`: the first of them; `channels`: where it goes
 * out to; `layout`: how the show places the cameras; `publishing`: which agent sends the show out, and how.
 */
export const SETUP_STEPS = ['connector', 'cameras', 'channels', 'layout', 'publishing'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
