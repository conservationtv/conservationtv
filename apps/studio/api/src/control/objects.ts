// The organisation's controller, as the environment reaches it (src/env/bindings.ts): one object per organisation,
// named by its ID (src/control/host.ts).

/** Whether an agent is answering the controller, and for how long it has not been. */
export interface Attendance {
  deviceId: string;
  attending: boolean;
  /** Seconds since it was last heard; null for one never heard since the controller could have. */
  quietSeconds: number | null;
}

/** What changed, when it concerns only some agents: one show, which only the agents of outputs following it run. */
export interface Changed {
  showId?: string;
}

export interface OrganisationController {
  /**
   * Something about the organisation changed, and has committed: look again, record who holds what now, and tell
   * the agents it concerns (every agent, unless `changed` says less) to ask for their configuration and everyone
   * watching that it changed. It says what changed and not how, so a missed or repeated one is harmless.
   */
  announce(changed?: Changed): Promise<void>;
  /** A subject's health, activity or freshness changed: the organisation's shows look again, and watchers are told. */
  healthChanged(): Promise<void>;
  /** Which of the organisation's agents are answering. */
  attendance(): Promise<Attendance[]>;
  /**
   * Hand it a WebSocket upgrade: an agent's (`/agent/<deviceId>`), which it hears from every few seconds, or a
   * member's (`/watch`), told whenever anything changes.
   */
  fetch(request: Request): Promise<Response>;
}

/** Every organisation's controller, by the organisation's ID. */
export interface Controllers {
  get(organisationId: string): OrganisationController;
}
