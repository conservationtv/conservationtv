import { ChooseDeliveryRule, ChooseIngestRule, reachable } from '../plan/rules.ts';

export { reachable };

// Which delivery of a stream a reader reads (docs/shows.md, Delivery): what delivers a stream is never a show's
// business, so each reader asks for the stream (`organisations.streams.connect`) by the protocols it can play, and is
// given one of its exposures. Pure: from the stream's exposures and their gateways and health, read first
// (src/gateways/connect.ts).
//
//   1. Candidates: the exposures on gateways the caller reaches. A gateway on no network is on the internet, reached by
//      everyone; one on a network is reached by a device on that network, and by nobody else.
//   2. Of those, the ones read by a protocol the caller named: each by the first of them its gateway speaks.
//   3. An output's input gateway, when it names one, leaves only that gateway.
//   4. Preferred in this order: on the caller's own network, then conservation.tv, then any other internet gateway;
//      those whose health is failing last, and after them any its gateway says is not live (asked only for a pushed
//      stream); then by the caller's order of protocols, then the oldest exposure.

/** One exposure of the stream, with what its gateway is and how it is doing. */
export interface DeliveryCandidate {
  exposureId: string;
  gatewayId: string;
  /** The gateway's network: null on the internet. */
  networkId: string | null;
  /** The protocols the gateway is read by. */
  egress: readonly string[];
  /** Whether the exposure is failing by its own state. */
  failing: boolean;
  /**
   * Whether its gateway says it is live now, where that was asked: only for a pushed stream, whose chains stand whether
   * or not anyone publishes them, so one of its several may be live and the rest not. Null where the gateway cannot say.
   */
  live?: boolean | null;
}

/** Who is reading, and how. */
export interface DeliveryReader {
  /** The caller's network: null for a member's browser, or a device on none, which reach the internet only. */
  networkId: string | null;
  /** The one gateway the caller's output reads from, when it names one. */
  inputGatewayId: string | null;
  /** The protocols the caller can play, in its order of preference. */
  protocols: readonly string[];
}

/** A gateway a publisher could deliver a pushed stream to, with what it is. */
export interface IngestCandidate {
  gatewayId: string;
  /** The gateway's network: null on the internet. */
  networkId: string | null;
  /** The protocols the gateway is published to. */
  ingest: readonly string[];
}

/** Who is publishing, and how. */
export interface IngestPublisher {
  /**
   * The network the publisher is on, as the person going live says ("on site"): null for the internet. The API cannot
   * tell for a browser or an encoder, so it is theirs to say.
   */
  networkId: string | null;
  /** The protocols the publisher can send, in its order of preference. */
  protocols: readonly string[];
}

/** The gateway a publisher publishes to, and the protocol it publishes by. */
export interface ChosenIngest {
  candidate: IngestCandidate;
  protocol: string;
}

/**
 * The gateway a pushed stream is published to (`route.ingest`, src/plan/rules.ts), mirroring a reader's choice: the gateways
 * the publisher reaches (the internet, and its own network) published to by a protocol it named, the one on its own
 * network first, then conservation.tv, then any other internet gateway; then by its order of protocols, then the
 * order given (oldest first). Undefined when none is.
 */
export function chooseIngest(
  candidates: readonly IngestCandidate[],
  publisher: IngestPublisher
): ChosenIngest | undefined {
  const chosen = ChooseIngestRule({
    networkId: publisher.networkId,
    protocols: [...publisher.protocols],
    candidates: candidates.map(({ gatewayId, networkId, ingest }) => ({ gatewayId, networkId, accepts: [...ingest] }))
  });
  const candidate = candidates.find(offered => offered.gatewayId === chosen?.gatewayId);
  return chosen === null || candidate === undefined ? undefined : { candidate, protocol: chosen.protocol };
}

/** The exposure a reader reads, and the protocol it reads it by. */
export interface ChosenDelivery {
  candidate: DeliveryCandidate;
  protocol: string;
}

/**
 * The delivery the reader reads (`route.delivery`, src/plan/rules.ts): undefined when none is reachable by a protocol
 * it named.
 */
export function chooseDelivery(
  candidates: readonly DeliveryCandidate[],
  reader: DeliveryReader
): ChosenDelivery | undefined {
  const chosen = ChooseDeliveryRule({
    networkId: reader.networkId,
    inputGatewayId: reader.inputGatewayId,
    protocols: [...reader.protocols],
    candidates: candidates.map(candidate => ({
      deliveryId: candidate.exposureId,
      gatewayId: candidate.gatewayId,
      networkId: candidate.networkId,
      offers: [...candidate.egress],
      failing: candidate.failing,
      live: candidate.live ?? null
    }))
  });
  const candidate = candidates.find(offered => offered.exposureId === chosen?.deliveryId);
  return chosen === null || candidate === undefined ? undefined : { candidate, protocol: chosen.protocol };
}
