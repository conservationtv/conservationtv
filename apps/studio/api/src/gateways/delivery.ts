import { ChooseDeliveryRule, ChooseIngestRule, reachable } from '../plan/rules.ts';

export { reachable };

export interface DeliveryCandidate {
  exposureId: string;
  gatewayId: string;
  networkId: string | null;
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

export interface IngestCandidate {
  gatewayId: string;
  networkId: string | null;
  ingest: readonly string[];
}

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
