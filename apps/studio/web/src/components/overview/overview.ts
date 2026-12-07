export interface SetupInputs {
  agents: readonly unknown[];
  cameras: readonly unknown[];
  channels: readonly unknown[];
}

export interface SetupStep {
  label: string;
  to: string;
  done: boolean;
}

/**
 * The way from nothing to a camera on air, in order, each step done once there's something of its kind. An
 * organisation starts with its network and its Main broadcast, and a camera comes with its stream, so what is left is
 * what only its people can do: run an agent on site, point it at a camera, and say where to go out.
 */
export function setupOf({ agents, cameras, channels }: SetupInputs): SetupStep[] {
  return [
    { label: 'Add an agent, and start it on a machine at your site', to: 'agents/new', done: agents.length > 0 },
    { label: 'Add a camera: its stream is made with it', to: 'cameras/new', done: cameras.length > 0 },
    { label: 'Connect a channel to go out on', to: 'channels', done: channels.length > 0 }
  ];
}
