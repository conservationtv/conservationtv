import type { Client } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import { PUBLISH_PROTOCOLS } from '../binaries/mediamtx.ts';
import { pushDestination } from '../mediamtx/push.ts';
import { peerDialing } from '../gateway/streams/peers.ts';
import { useRelayReach } from '../relays.ts';
import { type DeviceConfiguration, keepLeases, leased, type PreviewAsk } from '../studio.ts';
import type { ChannelsSpec, ReportedChannel } from './channels/runtime.ts';
import { isPushedPreviewProtocol, type PreviewPublish } from './obs/program.ts';
import type { ObsSpec } from './obs/runtime.ts';
import type { ShowSpec } from './show/runtime.ts';

// The output's keys, from the configuration's `obs` and `show` sections, the output the agent sends out
// (system/configuration.ts):
//
//   obs       the `obs` section as it is, but for each preview, with where to publish it from
//             `organisations.outputs.previews.connect`, asked with every protocol the agent can send
//             (`PUBLISH_PROTOCOLS`), kept until shortly before it expires: by MoQ, or pushed by URL as a forward of
//             the programme;
//   channels  its forwards whose channels have stats, each channel once, which the runtime reads with
//             `organisations.channels.stats.get` as it reports, so no credential is kept for them;
//   show      the `show` section as it is: the show driving OBS's scenes, absent when nothing in the studio does.

const logger = getLogger(['agent', 'studio']);

/** The configuration's `obs` and `show` sections. */
type ObsSection = NonNullable<DeviceConfiguration['obs']>;
type ShowSection = DeviceConfiguration['show'];

/** The output's keys' specs: `channels` absent with no channel to read, `show` absent with no show to follow. */
export interface OutputSpecs {
  obs: ObsSpec;
  channels: ChannelsSpec | undefined;
  show: ShowSpec | undefined;
}

/** The connection details `organisations.outputs.previews.connect` returns, whichever protocol. */
type PreviewConnection = Exclude<
  Awaited<ReturnType<Client['organisations']['outputs']['previews']['connect']['v3']>>,
  Error
>;

/**
 * The credentials kept between asks, each until shortly before it expires or another agent signs for its gateway: to
 * publish each preview, by its ID and signer (`<previewId>@<signer>`).
 */
export interface OutputLeases {
  previews: Map<string, PreviewConnection>;
}

/** The `obs` and `channels` specs of the `obs` section, and the `show` spec of the `show` section. */
export async function outputSpecs(
  obs: ObsSection,
  show: ShowSection,
  studio: Client,
  leases: OutputLeases
): Promise<OutputSpecs> {
  return { obs: await obsSpec(obs, studio, leases), channels: channelsSpec(obs), show };
}

/** The `channels` key's spec: each channel the `obs` section forwards to that has stats, once; absent for none. */
function channelsSpec(obs: ObsSection): ChannelsSpec | undefined {
  const channels = new Map<string, ReportedChannel>();
  for (const { organisationId, channelId, stats } of obs.forwards) {
    if (stats === true) channels.set(channelId, { organisationId, channelId });
  }
  if (channels.size === 0) return undefined;
  return { channels: [...channels.values()] };
}

/** The `obs` key's spec from the `obs` section: as it is, but for each preview, with where to publish it. */
async function obsSpec(obs: ObsSection, studio: Client, leases: OutputLeases): Promise<ObsSpec> {
  keepLeases(
    leases.previews,
    obs.previews.map(({ signer, connect }) => previewKey(connect.previewId, signer))
  );
  const previews: ObsSpec['previews'] = [];
  for (const { previewId, signer, connect: ask } of obs.previews) {
    // One whose credentials cannot be had is left out, and tried again next time.
    try {
      const publish = await previewTarget(studio, leases.previews, ask, signer);
      previews.push({ previewId, publish });
    } catch (error) {
      logger.error('Preview {previewId} is unavailable: {error}', { previewId, error });
    }
  }
  const { output, encoding, forwards, recording, program } = obs;
  return { output, encoding, forwards, previews, recording, program };
}

/** What a preview's lease is kept under: the preview, and who signs it. */
function previewKey(previewId: string, signer: string | null): string {
  return `${previewId}@${signer ?? ''}`;
}

/**
 * Where to publish the preview: by MoQ, the relay URL to dial at its path, its token apart (`relayDial`), the standby
 * relay's URL held beside it (peers.ts), and the broadcast under it; by any other protocol the agent can send, the URL to push to as MediaMTX's `forward` names it,
 * carrying its token as `?jwt=` (or, for WebRTC's WHIP, as its bearer token). From the lease `previews.connect` gives
 * (studio.ts), asked with every protocol the agent can send, or, as an API from before version 3 says, the one it was
 * told; kept for the agent that signs it, `signer`: when another agent takes the gateway over, the token it kept would
 * be refused, so it is asked for again. Throws if the API refuses, or offers a protocol the agent can't push by.
 */
async function previewTarget(
  studio: Client,
  connections: OutputLeases['previews'],
  ask: PreviewAsk,
  signer: string | null
): Promise<PreviewPublish> {
  const { connect } = studio.organisations.outputs.previews;
  const { protocol: told = 'moq', ...asked } = ask;
  // Version 1 for an API from before a preview stopped naming its rendition, which answers the same but for that.
  const renew = () => {
    if (connect.version === 3) return connect.v3({ ...asked, protocols: [...PUBLISH_PROTOCOLS] });
    return connect.version === 2 ? connect.v2({ ...asked, protocol: told }) : connect.v1({ ...asked, protocol: told });
  };
  // A lease kept for an earlier signer is no use now, and was forgotten as the spec was made (`obsSpec`).
  const key = previewKey(ask.previewId, signer);
  // A relay refused its credential as expired (program.ts tells it by the preview): asked for again at once.
  if (useRelayReach().takeExpired(ask.previewId)) connections.delete(key);
  const connection = await leased(connections, key, renew);
  if ('relay' in connection) {
    return { protocol: 'moq', ...peerDialing(connection, useRelayReach()), broadcast: connection.broadcast };
  }
  const { protocol } = connection;
  if (!isPushedPreviewProtocol(protocol)) {
    throw new Error(`Preview ${ask.previewId} is published by ${protocol}, which the agent cannot push by`);
  }
  // Not `new URL` alone: what it throws for a URL it can't parse carries the URL, and with it the token.
  if (!URL.canParse(connection.url)) throw new Error(`Preview ${ask.previewId} is pushed to a URL that can't be read`);
  const { dest, whipBearerToken } = pushDestination(protocol, connection.url, connection.token);
  return whipBearerToken === undefined ? { protocol, url: dest } : { protocol, url: dest, whipBearerToken };
}
