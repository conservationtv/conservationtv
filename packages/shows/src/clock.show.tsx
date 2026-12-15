import type { FC } from 'react';
import { Frame, Layer } from '@strangecyan/vignette';
import { z } from 'zod';

import { Clock } from './clock.frame.tsx';
import { defineLayer, FILL, type LayerDrawProps } from './layer.tsx';

// A clock, as a layer of a show (layer.tsx): the time in a zone, in the top right corner, over whatever is under it.
// Like every show it is a pure function of its params (the lint rules for `*.show.tsx` refuse hooks and timers); the
// clock keeps time in its own page (clock.frame.tsx), which vignette lays out over the whole canvas and which puts the
// time in its own top right corner.

/** The zone a clock reads unless it is given another: Central Time, as the broadcast's clock always read. */
export const DEFAULT_TIME_ZONE = 'America/Chicago';

/** Whether `zone` is an IANA time zone this runtime knows. */
function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const ClockLayerParamsSchema = z.strictObject({
  timeZone: z
    .string()
    .trim()
    .refine(isTimeZone, 'Choose a time zone, such as Europe/London.')
    .describe('The IANA time zone it reads, such as `Europe/London`.')
});
export type ClockLayerParams = z.output<typeof ClockLayerParamsSchema>;

const ClockDraw: FC<LayerDrawProps<ClockLayerParams>> = ({ params }) => {
  return (
    <Layer id="clock" style={FILL}>
      <Frame id="clock" of={Clock} params={{ timeZone: params.timeZone }} />
    </Layer>
  );
};

export const ClockLayer = defineLayer({
  name: 'Clock',
  description: 'the time in a zone (`timeZone`), in the top right corner',
  params: ClockLayerParamsSchema,
  Draw: ClockDraw
});
