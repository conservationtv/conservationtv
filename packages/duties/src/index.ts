import { rule } from '@conservationtv/rules';
import { z } from 'zod';

// An agent's duties, and what its gateway serves to do them.
//
// The plan (apps/studio/api/src/plan) says what each agent does for each delivery that is its business, in its own
// words: it holds the delivery at the gateway it runs, or sends it to a gateway someone else runs, from a camera it
// pulls, a publisher that pushes to it, or another delivery it already has. Nothing in a duty names what an agent runs.
//
// What an agent runs to do them is decided once, here (`ServeDutiesRule`): the places its gateway serves, and the
// sendings that read them. The studio API uses it to say the released configurations, which name paths and
// publishers; the agent uses it on the duties themselves. So the two cannot come to differ.

export const DutySourceSchema = z
  .object({
    kind: z
      .enum(['camera', 'publisher', 'delivery'])
      .describe(
        'What the connector takes it from: a camera it pulls, a publisher that pushes it to the gateway the connector runs, or another delivery it already has.'
      ),
    id: z.string().nullable().describe("The camera's device ID, or the delivery it reads: null for a publisher.")
  })
  .meta({ id: 'PlanDutySource' });
/** What an agent takes a signal from, to do its duty by a leg. */
export type DutySource = z.output<typeof DutySourceSchema>;

export const CarriedDutySchema = z.object({
  deliveryId: z.string().describe('The delivery the duty is for: the leg it arrives as.'),
  streamId: z.string(),
  does: z
    .enum(['hold', 'send'])
    .describe(
      'What the connector does: `hold` serves the delivery at the gateway it runs; `send` publishes it to a gateway someone else runs.'
    ),
  source: DutySourceSchema,
  gatewayId: z.string().describe('The gateway the delivery is at.')
});
/** One thing an agent does for a stream's delivery: what any saying of a duty has. */
export type CarriedDuty = z.output<typeof CarriedDutySchema>;

/** Where a delivery is on the gateway that has it, as the agent running it names the place. */
export const placeOf = (deliveryId: string) => `${deliveryId}/live`;

export const ServedPlaceSchema = z.object({
  name: z.string().describe('Where on the gateway it is served.'),
  deliveryId: z.string(),
  streamId: z.string(),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('camera'), cameraId: z.string() }).describe('Pulled from a camera while it is read.'),
    z.object({ kind: z.literal('place'), name: z.string() }).describe('Read from another place on the same gateway.'),
    z.object({ kind: z.literal('push') }).describe("Pushed to by the stream's publisher.")
  ])
});
/** A place a gateway serves a delivery at, and what fills it. */
export type ServedPlace = z.output<typeof ServedPlaceSchema>;

export const SendingSchema = z.object({
  deliveryId: z.string(),
  streamId: z.string(),
  gatewayId: z.string().describe('The gateway it is sent to.'),
  reads: z.string().describe('The place on its own gateway the connector reads to send it.')
});
/** A delivery an agent sends to a gateway someone else runs, read from a place on its own. */
export type Sending = z.output<typeof SendingSchema>;

export const ServedDutiesSchema = z.object({
  places: z.array(ServedPlaceSchema),
  sendings: z.array(SendingSchema)
});
/** What a gateway serves, and what its agent sends on, to do its duties. */
export type ServedDuties = z.output<typeof ServedDutiesSchema>;

/** What fills the place a duty is served at. */
function filledBy({ source }: CarriedDuty): ServedPlace['source'] {
  if (source.kind === 'camera') return { kind: 'camera', cameraId: source.id ?? '' };
  if (source.kind === 'delivery') return { kind: 'place', name: placeOf(source.id ?? '') };
  return { kind: 'push' };
}

export const ServeDutiesRule = rule({
  id: 'agent.serve',
  title: 'What a connector’s gateway serves and sends for its duties',
  description:
    'A delivery the connector serves has a place on its gateway, filled from the camera, by the publisher, or from the place of the delivery it copies. A delivery it sends has a sending, which reads a place: the place of the delivery it copies, or, sent straight from a camera or a publisher, a place of its own made for it. So a copy that is only sent on costs no place, and nothing is sent that is not first somewhere to be read.',
  input: z.object({ duties: z.array(CarriedDutySchema) }),
  output: ServedDutiesSchema,
  run: ({ duties }) => {
    // A place for what it holds, and for what it sends straight from its origin; a sending for all it does not hold.
    const places: ServedPlace[] = [];
    const sendings: Sending[] = [];
    for (const duty of duties) {
      // A copy only sent on reads the place of what it copies, and has none of its own.
      const { deliveryId, streamId, gatewayId, source } = duty;
      const copied = source.kind === 'delivery';
      if (duty.does === 'hold' || !copied) {
        places.push({ name: placeOf(deliveryId), deliveryId, streamId, source: filledBy(duty) });
      }
      if (duty.does === 'hold') continue;
      sendings.push({ deliveryId, streamId, gatewayId, reads: placeOf(copied ? (source.id ?? '') : deliveryId) });
    }
    return { places, sendings };
  }
});
export type ServeDutiesInput = rule.input<typeof ServeDutiesRule>;
export type ServeDutiesOutput = rule.output<typeof ServeDutiesRule>;
