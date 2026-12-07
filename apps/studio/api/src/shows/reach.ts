import { reachable, type DeliveryReader } from '../gateways/delivery.ts';
import { neededStreams, type ShowFacts } from './resolve.ts';

export interface OutputReader extends Pick<DeliveryReader, 'networkId' | 'inputGatewayId'> {
  outputId: string;
}

export interface OutputReach {
  outputId: string;
  inputGatewayId: string | null;
  streamIds: string[];
}

/**
 * For each reader, the streams the show needs (`neededStreams`) that have deliveries but none at a gateway it reaches,
 * in the order the show places them. A stream with no delivery at all is out of the lineup or shows its card
 * everywhere, so it is not this. `networks` is each gateway's network (null on the internet), built in or the
 * organisation's; a delivery whose gateway is not there is read by nobody.
 */
export function unreachableStreams(
  facts: ShowFacts,
  networks: ReadonlyMap<string, string | null>,
  readers: readonly OutputReader[]
): OutputReach[] {
  const placed = neededStreams(facts);
  const needed = placed.flatMap(streamId => facts.streams.filter(stream => stream.id === streamId));
  const delivered = needed.filter(stream => stream.exposures.length > 0);
  return readers.map(reader => {
    const reaches = (gatewayId: string) => {
      const networkId = networks.get(gatewayId);
      return networkId !== undefined && reachable({ gatewayId, networkId }, reader);
    };
    const unreached = delivered.filter(stream => !stream.exposures.some(exposure => reaches(exposure.gatewayId)));
    const streamIds = unreached.map(stream => stream.id);
    const { outputId, inputGatewayId } = reader;
    return { outputId, inputGatewayId, streamIds };
  });
}
