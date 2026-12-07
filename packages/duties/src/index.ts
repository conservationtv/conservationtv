import { rule } from '@conservationtv/rules';
import { z } from 'zod';

export const DutySourceSchema = z
  .object({
    kind: z
      .enum(['camera', 'publisher', 'delivery'])
      .describe(
        'What the agent takes it from: a camera it pulls, a publisher that pushes it to the gateway the agent runs, or another delivery it already has.'
      ),
    id: z.string().nullable().describe("The camera's device ID, or the delivery it reads: null for a publisher.")
  })
  .meta({ id: 'PlanDutySource' });
export type DutySource = z.output<typeof DutySourceSchema>;

export const CarriedDutySchema = z.object({
  deliveryId: z.string().describe('The delivery the duty is for: the leg it arrives as.'),
  streamId: z.string(),
  does: z
    .enum(['hold', 'send'])
    .describe(
      'What the agent does: `hold` serves the delivery at the gateway it runs; `send` publishes it to a gateway someone else runs.'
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
export type ServedPlace = z.output<typeof ServedPlaceSchema>;

export const SendingSchema = z.object({
  deliveryId: z.string(),
  streamId: z.string(),
  gatewayId: z.string().describe('The gateway it is sent to.'),
  reads: z.string().describe('The place on its own gateway the agent reads to send it.')
});
export type Sending = z.output<typeof SendingSchema>;

export const ServedDutiesSchema = z.object({
  places: z.array(ServedPlaceSchema),
  sendings: z.array(SendingSchema)
});
export type ServedDuties = z.output<typeof ServedDutiesSchema>;

function filledBy({ source }: CarriedDuty): ServedPlace['source'] {
  if (source.kind === 'camera') return { kind: 'camera', cameraId: source.id ?? '' };
  if (source.kind === 'delivery') return { kind: 'place', name: placeOf(source.id ?? '') };
  return { kind: 'push' };
}

export const ServeDutiesRule = rule({
  id: 'agent.serve',
  title: 'What an agent’s gateway serves and sends for its duties',
  description:
    'A delivery the agent serves has a place on its gateway, filled from the camera, by the publisher, or from the place of the delivery it copies. A delivery it sends has a sending, which reads a place: the place of the delivery it copies, or, sent straight from a camera or a publisher, a place of its own made for it. So a copy that is only sent on costs no place, and nothing is sent that is not first somewhere to be read.',
  input: z.object({ duties: z.array(CarriedDutySchema) }),
  output: ServedDutiesSchema,
  run: ({ duties }) => {
    const places: ServedPlace[] = [];
    const sendings: Sending[] = [];
    for (const duty of duties) {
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
