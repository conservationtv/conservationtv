import type { FC, ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { CloudSlashIcon } from '@phosphor-icons/react';
import type { System } from '@conservationtv/agent-sdk';
import { Alert, AlertDescription, AlertTitle } from '@conservationtv/ui/components/alert';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle
} from '@conservationtv/ui/components/item';

import { Fact, FactLabel, Facts, FactValue } from '@/components/common/page';
import { StatusLabel, type Status } from '@/components/common/status';
import { useOrganisationId } from '@/hooks/use-organisation';
import { formatBytes, formatDuration, formatRelative } from '@/lib/format';
import { agentSystemQueryOptions } from '@/queries/agent-system';

export interface AgentLiveProps {
  /** The agent's device's public ID: its iroh endpoint ID. */
  publicId: string;
}

export const AgentLive: FC<AgentLiveProps> = ({ publicId }) => {
  const organisationId = useOrganisationId();
  const liveQuery = useSuspenseQuery(agentSystemQueryOptions(organisationId, publicId));
  const live = liveQuery.data;
  if ('failure' in live) {
    return (
      <Alert>
        <CloudSlashIcon />
        <AlertTitle>Can’t reach this agent</AlertTitle>
        <AlertDescription>
          {live.failure} Trying again shortly. What it last reported to the studio is still shown above.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <Machine machine={live.system.machine.runtime.latest} />
      <ItemGroup className="gap-2">
        <MediamtxRuntime streams={live.system.streams} />
        <ObsRuntime obs={live.system.obs} />
        <MetricsRuntime metrics={live.system.metrics} />
      </ItemGroup>
    </div>
  );
};

type MachineSample = System['machine']['runtime']['latest'];

interface MachineProps {
  machine: MachineSample;
}

function usedShare(total: number, free: number): string {
  return `${Math.round(((total - free) / total) * 100)}%`;
}

/**
 * What of the machine's memory programs can still have, as its OS judges it. An agent from before `available` was
 * reported sends only what is unused outright, which on macOS is near nothing, so it reads as nearly full.
 */
function availableMemory(memory: NonNullable<MachineSample>['memory']): number {
  // SAFETY: the type is the current agent's; an older one leaves `available` out.
  const available: number | undefined = memory.available;
  return available ?? memory.free;
}

const Machine: FC<MachineProps> = ({ machine }) => {
  if (!machine)
    return <p className="text-custom-13 text-muted-foreground">The agent hasn’t sampled its machine yet.</p>;
  const address = machine.addresses.find(candidate => candidate.preferred) ?? machine.addresses[0];
  return (
    <Facts>
      <Fact>
        <FactLabel>Processor</FactLabel>
        <FactValue>
          {machine.cpuUtilisation === null ? 'Measuring' : `${Math.round(machine.cpuUtilisation)}%`} of{' '}
          {machine.cpuCount} cores
        </FactValue>
      </Fact>
      <Fact>
        <FactLabel>Load</FactLabel>
        <FactValue>{machine.load.toFixed(2)}</FactValue>
      </Fact>
      <Fact>
        <FactLabel>Memory</FactLabel>
        <FactValue>
          {usedShare(machine.memory.total, availableMemory(machine.memory))} of {formatBytes(machine.memory.total)}
        </FactValue>
      </Fact>
      <Fact>
        <FactLabel>Disk</FactLabel>
        <FactValue>
          {machine.disk
            ? `${usedShare(machine.disk.total, machine.disk.free)} of ${formatBytes(machine.disk.total)}`
            : 'Unknown'}
        </FactValue>
      </Fact>
      <Fact>
        <FactLabel>Up for</FactLabel>
        <FactValue>{formatDuration(machine.uptimeSeconds)}</FactValue>
      </Fact>
      <Fact>
        <FactLabel>Agent memory</FactLabel>
        <FactValue>{formatBytes(machine.agentRss)}</FactValue>
      </Fact>
      <Fact>
        <FactLabel>Address</FactLabel>
        <FactValue>{address ? `${address.address} (${address.interface})` : 'None found'}</FactValue>
      </Fact>
    </Facts>
  );
};

const processStatuses = {
  running: 'ok',
  starting: 'unknown',
  stopped: 'unknown',
  crashed: 'failing'
} satisfies Record<System['streams']['runtime']['state'], Status>;

const processWords = {
  running: 'Running',
  starting: 'Starting',
  stopped: 'Stopped',
  crashed: 'Crashed'
} satisfies Record<System['streams']['runtime']['state'], string>;

type Apply = System['streams']['apply'];

interface RuntimeRowProps {
  title: ReactNode;
  /** What it is doing, in a line. */
  children: ReactNode;
  status: Status;
  word: string;
  apply: Apply;
  error: string | null;
}

const RuntimeRow: FC<RuntimeRowProps> = ({ title, children, status, word, apply, error }) => {
  const failure =
    apply.state === 'failed' ? `Couldn’t apply its configuration (attempt ${apply.attempt}): ${apply.error}` : error;
  return (
    <Item variant="outline">
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        <ItemDescription>{children}</ItemDescription>
        {failure && <p className="text-custom-12 text-destructive">{failure}</p>}
      </ItemContent>
      <ItemActions>
        <StatusLabel status={apply.state === 'failed' ? 'failing' : status}>
          {apply.state === 'applying' ? 'Applying configuration' : word}
        </StatusLabel>
      </ItemActions>
    </Item>
  );
};

interface MediamtxRuntimeProps {
  streams: System['streams'];
}

const MediamtxRuntime: FC<MediamtxRuntimeProps> = ({ streams }) => {
  const { runtime, apply } = streams;
  return (
    <RuntimeRow
      title="MediaMTX"
      status={processStatuses[runtime.state]}
      word={runtime.installing ? 'Installing' : processWords[runtime.state]}
      apply={apply}
      error={runtime.lastError}
    >
      {runtime.servingVersion ?? runtime.version ?? 'No version yet'}
      {runtime.pid === null ? null : ` · process ${runtime.pid}`}
      {runtime.restarts > 0 ? ` · restarted ${runtime.restarts} times` : null}
    </RuntimeRow>
  );
};

interface ObsRuntimeProps {
  obs: System['obs'];
}

const ObsRuntime: FC<ObsRuntimeProps> = ({ obs }) => {
  const { runtime, apply } = obs;
  const idle = runtime.output === null && runtime.state === 'stopped';
  return (
    <RuntimeRow
      title="OBS"
      status={processStatuses[runtime.state]}
      word={idle ? 'Not in use' : runtime.installing ? 'Installing' : processWords[runtime.state]}
      apply={apply}
      error={runtime.lastError}
    >
      {idle ? 'This agent doesn’t run an output.' : (runtime.version ?? 'No version yet')}
      {runtime.control === 'external' ? ' · driven from outside' : null}
      {runtime.streaming ? ` · ${runtime.streaming}` : null}
      {runtime.program ? ` · forwarding to ${runtime.program.forwards.length} channels` : null}
    </RuntimeRow>
  );
};

interface MetricsRuntimeProps {
  metrics: System['metrics'];
}

const MetricsRuntime: FC<MetricsRuntimeProps> = ({ metrics }) => {
  const { runtime, apply } = metrics;
  return (
    <RuntimeRow
      title="Reporting"
      status={runtime.running ? 'ok' : 'unknown'}
      word={runtime.running ? 'Running' : 'Stopped'}
      apply={apply}
      error={runtime.lastError}
    >
      {runtime.lastSubmittedAt
        ? `Last sent to the studio ${formatRelative(runtime.lastSubmittedAt)}`
        : 'Nothing sent yet'}
      {runtime.pending > 0 ? ` · ${runtime.pending} waiting to send` : null}
    </RuntimeRow>
  );
};
