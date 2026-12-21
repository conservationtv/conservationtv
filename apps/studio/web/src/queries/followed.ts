// How often to ask again for what the organisation's controller says has changed (src/hooks/use-controller-follow.ts):
// the organisation's topology, plan and status. They are asked for again whenever it says so, which is whenever
// anything about them changes, so this is only for a change it failed to say.

export const FOLLOWED_REFETCH_MS = 5 * 60_000;
