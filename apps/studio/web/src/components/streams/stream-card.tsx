import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import { BitrateChart } from '@/components/streams/stream-chart';
import { STREAM_LINES, useStreamChart, type ChartedStream } from '@/components/streams/stream-charts';

export const StreamGrid: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return <div className={cn('grid grid-cols-1 gap-x-10 gap-y-16 @5xl/page:grid-cols-2', className)} {...props} />;
};

export const StreamCard: FC<ComponentProps<'article'>> = ({ className, ...props }) => {
  return <article className={cn('flex min-w-0 flex-col gap-5', className)} {...props} />;
};

export const StreamCardTitle: FC<ComponentProps<'h2'>> = ({ className, ...props }) => {
  return <h2 className={cn('text-custom-17 font-medium text-foreground', className)} {...props} />;
};

export const StreamCardNote: FC<ComponentProps<'p'>> = ({ className, ...props }) => {
  return <p className={cn('text-custom-13 text-muted-foreground', className)} {...props} />;
};

export interface StreamCardChartProps {
  stream: ChartedStream;
}

export const StreamCardChart: FC<StreamCardChartProps> = ({ stream }) => {
  const { chart, chartWindow } = useStreamChart(stream);
  return <BitrateChart lines={STREAM_LINES} rows={chart.rows} from={chartWindow.from} to={chartWindow.to} />;
};
