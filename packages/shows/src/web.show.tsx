import type { FC } from 'react';
import { Browser, Layer } from '@strangecyan/vignette';
import { z } from 'zod';

import { defineLayer, FILL, type LayerDrawProps } from './layer.tsx';

// A web page, as a layer of a show (layer.tsx): a page someone else makes, such as an overlay from Pogly or
// StreamElements, over the whole canvas and over whatever is under it. vignette's `<Browser>` is a transparent browser
// source in OBS and a sandboxed iframe in a browser, so the page shows only what it draws itself. Its sound, such as an
// alert's, is heard through the show's mix: the show's level is its master, and muting the show mutes it. Like every
// show it is a pure function of its params (the lint rules for `*.show.tsx` refuse hooks and timers).

const WebLayerParamsSchema = z.strictObject({
  url: z
    .string()
    .trim()
    .max(2048)
    .pipe(z.url({ protocol: /^https?$/u, error: 'Enter the page’s address, such as https://example.com/overlay.' }))
    .describe(
      "The page, by `https:` (or `http:`). It runs in every OBS sending the show out and on every member's screen watching it, so it is no secret."
    )
});
export type WebLayerParams = z.output<typeof WebLayerParamsSchema>;

const WebDraw: FC<LayerDrawProps<WebLayerParams>> = ({ params, show }) => {
  return (
    <Layer id="page" style={FILL}>
      <Browser id="page" url={params.url} audio={{ muted: show.mix.muted }} />
    </Layer>
  );
};

export const WebLayer = defineLayer({
  name: 'Web page',
  description: 'a page (`url`) over the whole canvas, such as an overlay from Pogly or StreamElements',
  params: WebLayerParamsSchema,
  Draw: WebDraw
});
