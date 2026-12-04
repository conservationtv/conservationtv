// What a new organisation still has to set up, worked out from its lists. Pure derivation; the overview reads the
// lists once, together.

/** The lists the setup steps are judged by: only whether each has anything in it. */
export interface SetupInputs {
  networks: readonly unknown[];
  agents: readonly unknown[];
  cameras: readonly unknown[];
  streams: readonly unknown[];
}

/** A step a new organisation takes on the way to its first stream, and whether it is done. */
export interface SetupStep {
  label: string;
  /** The page it is done on, relative to the organisation. */
  to: string;
  done: boolean;
}

/** The way from nothing to a first stream, in order, each step done once there's something of its kind. */
export function setupOf({ networks, agents, cameras, streams }: SetupInputs): SetupStep[] {
  return [
    { label: 'Add a network: the site your cameras are on', to: 'networks', done: networks.length > 0 },
    { label: 'Add an agent to it, and start it on a machine there', to: 'agents', done: agents.length > 0 },
    { label: 'Add a camera', to: 'cameras', done: cameras.length > 0 },
    { label: 'Create a stream from it', to: 'streams/new', done: streams.length > 0 }
  ];
}
