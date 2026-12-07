import { useEffect, useState, type FC } from 'react';
import { frame } from '@strangecyan/vignette/frame';
import { z } from 'zod';

import { outline } from './outline.ts';

function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short'
  });
}

const FONT_FACE = `@font-face { font-family: "Nunito"; src: url("assets/fonts/Nunito.woff2") format("woff2"); font-weight: 200 1000; font-display: block; }`;

const ClockParamsSchema = z.object({
  timeZone: z.string().min(1)
});
export type ClockParams = z.output<typeof ClockParamsSchema>;

const ClockView: FC<ClockParams> = ({ timeZone }) => {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const text = formatter(timeZone).format(now);
  return (
    <>
      <style>{FONT_FACE}</style>
      <div
        style={{
          boxSizing: 'border-box',
          width: '100vw',
          height: '100vh',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'flex-end',
          padding: '0 24px',
          lineHeight: '96px',
          fontFamily: 'Nunito, sans-serif',
          fontWeight: 700,
          fontSize: '48px',
          fontVariantNumeric: 'tabular-nums',
          color: '#ffffff',
          textShadow: outline(4),
          whiteSpace: 'nowrap'
        }}
      >
        {text}
      </div>
    </>
  );
};

export const Clock = frame({ name: 'Clock', params: ClockParamsSchema, view: ClockView });
