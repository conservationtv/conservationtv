import { useSuspenseQuery } from '@tanstack/react-query';
import type { Output } from '@conservationtv/studio-sdk';

import { forwardSubjectId, previewSubjectId, programSubjectId } from '@/components/devices/subjects';
import {
  bitrateRows,
  type BitrateLine,
  type BitrateRow,
  toRange,
  totalBitrate,
  useChartWindow,
  type ChartWindow,
  type ReportedSeries
} from '@/components/streams/stream-charts';
import { useOrganisationId } from '@/hooks/use-organisation';
import { metricQueryQueryOptions } from '@/queries/streams';

const PROGRAM_INGEST_BITRATE = 'program.ingest.bitrate';
const FORWARD_EGRESS_BITRATE = 'forward.egress.bitrate';
const PREVIEW_EGRESS_BITRATE = 'preview.egress.bitrate';
const METRICS = [PROGRAM_INGEST_BITRATE, FORWARD_EGRESS_BITRATE, PREVIEW_EGRESS_BITRATE];

export const OUTPUT_LINES: BitrateLine[] = [
  { key: 'programme', label: 'Programme', colour: 'var(--chart-1)', style: 'area' },
  { key: 'channels', label: 'To channels', colour: 'var(--chart-3)', style: 'dashed' },
  { key: 'previews', label: 'To previews', colour: 'var(--chart-2)', style: 'dotted' }
];

export const PART_LINES: BitrateLine[] = [{ key: 'sent', label: 'Sent', colour: 'var(--chart-3)', style: 'area' }];

/** An output's charts: the whole output's, and each forward's and preview's by its ID, over one window. */
export interface OutputChart {
  chartWindow: ChartWindow;
  rows: BitrateRow[];
  parts: Map<string, BitrateRow[]>;
}

export function useOutputChart(output: Output): OutputChart {
  const organisationId = useOrganisationId();
  const chartWindow = useChartWindow();
  const range = toRange(chartWindow.from, chartWindow.to);
  const subjectIds = [
    programSubjectId(output.id),
    ...output.forwards.map(forward => forwardSubjectId(forward.id)),
    ...output.previews.map(preview => previewSubjectId(preview.id))
  ];
  const { data: series } = useSuspenseQuery(metricQueryQueryOptions(organisationId, subjectIds, METRICS, range));
  return {
    chartWindow,
    rows: bitrateRows(chartWindow, {
      programme: totalBitrate(series.filter(({ name }) => name === PROGRAM_INGEST_BITRATE)),
      channels: totalBitrate(series.filter(({ name }) => name === FORWARD_EGRESS_BITRATE)),
      previews: totalBitrate(series.filter(({ name }) => name === PREVIEW_EGRESS_BITRATE))
    }),
    parts: new Map([
      ...output.forwards.map(forward => partChart(forward.id, forwardSubjectId(forward.id), series, chartWindow)),
      ...output.previews.map(preview => partChart(preview.id, previewSubjectId(preview.id), series, chartWindow))
    ])
  };
}

function partChart(
  id: string,
  subjectId: string,
  series: ReportedSeries[],
  chartWindow: ChartWindow
): [string, BitrateRow[]] {
  const sent = totalBitrate(series.filter(candidate => candidate.subjectId === subjectId));
  return [id, bitrateRows(chartWindow, { sent })];
}
