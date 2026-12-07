import type { FC, ReactNode } from 'react';
import { BroadcastIcon, CloudIcon, HardDrivesIcon, TwitchLogoIcon } from '@phosphor-icons/react';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@conservationtv/ui/components/item';

import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import { StatusLabel } from '@/components/common/status';
import { OUTPUT_LINES, PART_LINES, useOutputChart } from '@/components/outputs/output-charts';
import type { OutputDetail } from '@/components/outputs/output-detail';
import { BitrateChart, BitrateChartLegend, BitrateChartPlaceholder } from '@/components/streams/stream-chart';
import { statusLabels } from '@/components/streams/topology';
import { anyReported, type BitrateRow, type ChartWindow } from '@/components/streams/stream-charts';

export interface OutputTrafficProps {
  detail: OutputDetail;
}

export const OutputTraffic: FC<OutputTrafficProps> = ({ detail }) => {
  const { chartWindow, rows, parts } = useOutputChart(detail.output);
  return (
    <div className="flex flex-col gap-10">
      <ProgrammeSection>
        <div className="flex flex-col gap-2">
          <BitrateChart lines={OUTPUT_LINES} rows={rows} from={chartWindow.from} to={chartWindow.to} className="h-52" />
          {!anyReported(rows) && (
            <p className="text-custom-12 text-muted-foreground">
              Nothing has reported traffic in the last three hours. Its agent reports it while OBS runs.
            </p>
          )}
        </div>
      </ProgrammeSection>
      {(detail.forwards.length > 0 || detail.previews.length > 0) && (
        <Section>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>Each way out</SectionTitle>
              <SectionDescription>What each channel and preview is sent of the programme.</SectionDescription>
            </SectionHeading>
          </SectionHeader>
          <ItemGroup className="gap-2">
            {detail.forwards.map(part => (
              <PartTraffic key={part.forward.id} rows={parts.get(part.forward.id) ?? []} chartWindow={chartWindow}>
                <ItemMedia variant="icon">
                  {part.channel?.kind === 'twitch' ? <TwitchLogoIcon /> : <BroadcastIcon />}
                </ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="flex-wrap">
                    {part.name}
                    {part.forward.enabled ? (
                      <StatusLabel status={part.status}>{statusLabels[part.status]}</StatusLabel>
                    ) : (
                      <StatusLabel status="unknown">Off</StatusLabel>
                    )}
                  </ItemTitle>
                </ItemContent>
              </PartTraffic>
            ))}
            {detail.previews.map(part => (
              <PartTraffic key={part.preview.id} rows={parts.get(part.preview.id) ?? []} chartWindow={chartWindow}>
                <ItemMedia variant="icon">{part.gateway?.networkId ? <HardDrivesIcon /> : <CloudIcon />}</ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="flex-wrap">
                    {part.name}
                    <StatusLabel status={part.status}>{statusLabels[part.status]}</StatusLabel>
                  </ItemTitle>
                </ItemContent>
              </PartTraffic>
            ))}
          </ItemGroup>
        </Section>
      )}
    </div>
  );
};

export const OutputTrafficPlaceholder: FC = () => {
  return (
    <ProgrammeSection>
      <BitrateChartPlaceholder lines={OUTPUT_LINES} className="h-52" />
    </ProgrammeSection>
  );
};

interface ProgrammeSectionProps {
  children: ReactNode;
}

const ProgrammeSection: FC<ProgrammeSectionProps> = ({ children }) => {
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Programme</SectionTitle>
          <SectionDescription>
            What OBS sends, and what goes out of it to channels and previews, in bits a second.
          </SectionDescription>
        </SectionHeading>
        <BitrateChartLegend lines={OUTPUT_LINES} />
      </SectionHeader>
      {children}
    </Section>
  );
};

interface PartTrafficProps {
  rows: BitrateRow[];
  chartWindow: ChartWindow;
  children: ReactNode;
}

const PartTraffic: FC<PartTrafficProps> = ({ rows, chartWindow, children }) => {
  const reported = anyReported(rows);
  return (
    <Item variant="outline" className="flex-col flex-nowrap items-stretch">
      <div className="flex items-start gap-2.5">
        {children}
        {!reported && <span className="text-custom-12 text-muted-foreground">Nothing reported</span>}
      </div>
      {reported && (
        <BitrateChart lines={PART_LINES} rows={rows} from={chartWindow.from} to={chartWindow.to} className="h-20" />
      )}
    </Item>
  );
};
