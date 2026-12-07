import type { FC } from 'react';

import { BitrateChart } from '@/components/streams/stream-chart';
import { anyReported, STREAM_LINES, useStreamChart, type ChartedStream } from '@/components/streams/stream-charts';

export interface StreamTrafficChartProps {
  stream: ChartedStream;
}

export const StreamTrafficChart: FC<StreamTrafficChartProps> = ({ stream }) => {
  const { chart, chartWindow } = useStreamChart(stream);
  const reported = anyReported(chart.rows);
  return (
    <div className="flex flex-col gap-2">
      <BitrateChart
        lines={STREAM_LINES}
        rows={chart.rows}
        from={chartWindow.from}
        to={chartWindow.to}
        className="h-52"
      />
      {!reported && (
        <p className="text-custom-12 text-muted-foreground">Nothing has reported traffic in the last three hours.</p>
      )}
    </div>
  );
};
