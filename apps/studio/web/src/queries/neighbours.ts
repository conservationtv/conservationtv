import { queryOptions } from '@tanstack/react-query';
import type { Camera } from '@conservationtv/studio-sdk';
import type { Neighbour } from '@conservationtv/agent-sdk';

import { askAgent } from '@/lib/agent-connection';

// What each agent finds on its network (`neighbours.list`), asked of the agent directly over iroh
// (src/lib/agent-connection.ts): for now, Axis cameras answering Bonjour, UPnP or WS-Discovery. The agent listens for
// a few seconds before it answers, unless it just has, so an answer is kept for a little while here too.

/** One device an agent found. */
export type FoundDevice = Neighbour['neighbours'][number];

/** A camera an agent found, and the network it found it on. */
export interface FoundCamera {
  device: FoundDevice;
  networkId: string;
}

/**
 * What a found camera is told apart by: its network, and its serial number, or else its web address (one machine may
 * serve several cameras, as a simulator does).
 */
export function foundCameraKey({ device, networkId }: FoundCamera): string {
  return `${networkId}:${device.serialNumber ?? device.webUrl}`;
}

/**
 * What a found camera is called here: the name it gives itself, unless that is still the one it came with (its model,
 * then its serial number), when its model is plainer.
 */
export function foundCameraName({ device }: FoundCamera): string {
  const { name, model, serialNumber, address } = device;
  const factoryName = name !== undefined && serialNumber !== undefined && name.endsWith(` - ${serialNumber}`);
  if (factoryName) return model ?? name.slice(0, -` - ${serialNumber}`.length);
  return name ?? model ?? `Camera at ${address}`;
}

/** How long an agent's answer is used before it is asked again. */
const FRESH_MS = 30_000;

/**
 * What the agent finds on its network. An agent that can't be reached (it is off, the relay is down) comes back as its
 * failure's message rather than thrown, so the others' answers are still shown.
 */
export const agentNeighboursQueryOptions = (organisationId: string, agentPublicId: string) =>
  queryOptions({
    queryKey: ['agent-direct', organisationId, agentPublicId, 'neighbours'] as const,
    queryFn: async () => {
      try {
        const answer = await askAgent(organisationId, agentPublicId, agent => agent.neighbours.list.v1());
        return { neighbours: answer.neighbours };
      } catch (error) {
        return { failure: error instanceof Error ? error.message : String(error) };
      }
    },
    staleTime: FRESH_MS
  });

/** Where a camera or a device is reached: a host, lowercase, and a port. */
interface Endpoint {
  host: string;
  port: number;
}

/** Where `url` reaches, with `defaultPort` when it names none. */
function endpointOf(url: string, defaultPort: number): Endpoint | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  const port = parsed.port === '' ? defaultPort : Number(parsed.port);
  return { host: parsed.hostname.toLowerCase(), port };
}

/**
 * Where a camera is reached, as the device it was found as would be: an Axis camera by its web address, and any other
 * by its RTSP URL. One machine may serve several cameras, a port each, as a simulator does: so the port counts too.
 */
function cameraEndpoint(camera: Camera): Endpoint | undefined {
  if (camera.settings.driver === 'axis') return endpointOf(camera.settings.host, 80);
  return endpointOf(camera.settings.url, 554);
}

/** The names a device answers to, lowercase: its address, and its host name on the link. */
function namesOf(device: FoundDevice): Set<string> {
  const names = [device.address, device.hostname?.toLowerCase()];
  return new Set(names.filter(name => name !== undefined));
}

/**
 * Whether `device`, found on `networkId`, is one of the organisation's `cameras` already: one on that network (or on
 * none) reached at its address or its host name, and at its web port (an Axis camera) or its RTSP port (another).
 */
export function isRegistered(device: FoundDevice, networkId: string, cameras: Camera[]): boolean {
  const names = namesOf(device);
  const webPort = endpointOf(device.webUrl, 80)?.port;
  const rtspPort = device.rtspPort ?? 554;
  return cameras.some(camera => {
    // A camera on another network is another camera, even at the same address; one on no network could be anywhere.
    const network = camera.device?.networkId ?? null;
    if (network !== null && network !== networkId) return false;
    const endpoint = cameraEndpoint(camera);
    if (endpoint === undefined || !names.has(endpoint.host)) return false;
    const port = camera.settings.driver === 'axis' ? webPort : rtspPort;
    return endpoint.port === port;
  });
}
