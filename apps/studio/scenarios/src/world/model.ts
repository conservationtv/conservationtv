import type {
  AgentListV1Output,
  CameraListV2Output,
  ChatCommandListV2Output,
  ControlGetV1Output,
  DeviceListAddressesV1Output,
  DeviceListV2Output,
  GatewayListEndpointsV1Output,
  InvitationListMineV1Output,
  InvitationListV1Output,
  LiveListV1Output,
  MemberListV1Output,
  OrganisationListV1Output,
  OutputListV2Output,
  PersonalEnsureV1Params,
  ShowListV2Output,
  StreamListV2Output,
  TopologyGetV2Output
} from '@conservationtv/studio-sdk/versions';

import type { MemberFact } from '../../../api/src/shows/resolve.ts';
import type { WorldSpec } from './spec.ts';

type Topology = TopologyGetV2Output;

export type NetworkRow = Topology['networks'][number];
export type DeviceRow = DeviceListV2Output['devices'][number];
export type AgentRow = AgentListV1Output['agents'][number];
export type CameraRow = CameraListV2Output['cameras'][number];
interface WithCertificate {
  tls: unknown;
}
export type GatewayRow = Extract<Topology['gateways'][number], WithCertificate>;
export type StreamRow = StreamListV2Output['streams'][number];
export type ShowRow = ShowListV2Output['shows'][number];
export type ShowStreamRow = MemberFact;
export type OutputRow = OutputListV2Output['outputs'][number];
export type ChannelRow = Topology['channels'][number];
export type StateRow = Topology['states'][number];
export type ChatCommandRow = ChatCommandListV2Output['commands'][number];
export type LiveRow = LiveListV1Output['exposures'][number];

export interface PersonalStreamRow {
  userId: string;
  device: PersonalEnsureV1Params['device'];
  streamId: string;
}
export type MemberRow = MemberListV1Output['members'][number];
export type InvitationRow = InvitationListV1Output['invitations'][number];
export type MyInvitationRow = InvitationListMineV1Output['invitations'][number];
export type OrganisationListing = OrganisationListV1Output['organisations'][number];
export type AddressRow = DeviceListAddressesV1Output['addresses'][number];
export type EndpointRow = GatewayListEndpointsV1Output['endpoints'][number];
export type OutputControl = ControlGetV1Output;

export interface Viewer {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

export interface Incident {
  subjectId: string;
  summary: string;
}

export interface World {
  spec: WorldSpec;
  /** The moment the world is at: every time in it is relative to this, and the browser's clock is fixed to it. */
  now: string;
  viewer: Viewer;
  organisations: OrganisationListing[];
  members: MemberRow[];
  invitations: InvitationRow[];
  myInvitations: MyInvitationRow[];
  networks: NetworkRow[];
  devices: DeviceRow[];
  agents: AgentRow[];
  cameras: CameraRow[];
  gateways: GatewayRow[];
  streams: StreamRow[];
  shows: ShowRow[];
  /** Each show's `show_stream` rows, by show ID, as its last sync left them: its lineup normalised. */
  showStreams: Record<string, ShowStreamRow[]>;
  sharedStreams: string[];
  personalStreams: PersonalStreamRow[];
  publishing: string[];
  outputs: OutputRow[];
  channels: ChannelRow[];
  chatCommands: ChatCommandRow[];
  states: StateRow[];
  addresses: Record<string, AddressRow[]>;
  endpoints: Record<string, EndpointRow[]>;
  outputControls: Record<string, OutputControl>;
  incidents: Incident[];
}

export function focusOrganisation(world: World): OrganisationListing | undefined {
  return world.organisations[0];
}
