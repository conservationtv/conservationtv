import { useEffect, type ComponentProps, type FC } from 'react';
import { useSelector, useStore } from '@xstate/store-react';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport
} from '@conservationtv/ui/components/message-scroller';
import { ToggleGroup, ToggleGroupItem } from '@conservationtv/ui/components/toggle-group';
import { cn } from '@conservationtv/ui/lib/utils';

import { followAgentLogs } from '@/components/agents/agent-log-stream';
import { StatusLabel } from '@/components/common/status';
import { useOrganisationId } from '@/hooks/use-organisation';
import {
  agentLogsStoreConfig,
  AgentLogsStoreContext,
  useAgentLogsStore,
  type AgentLogLine,
  type AgentLogsShowing
} from '@/stores/agent-logs';

// An agent's logs as it writes them, followed from this browser over iroh (agent-log-stream.ts), as the agent page's
// live side is: nothing passes through the studio API. `AgentLogs` follows them for as long as it is rendered and
// shares what it hears with the parts placed inside it.
//
//   <AgentLogs publicId={…}>
//     <AgentLogsLink />
//     <AgentLogsFilter />
//     <AgentLogsLines className="h-96" />
//   </AgentLogs>

export interface AgentLogsProps {
  /** The agent's device's public ID: its iroh endpoint ID. */
  publicId: string;
  children: React.ReactNode;
}

/** Follows the agent's logs while it is rendered, for the parts inside it to show. */
export const AgentLogs: FC<AgentLogsProps> = ({ publicId, children }) => {
  const organisationId = useOrganisationId();
  const store = useStore(agentLogsStoreConfig);
  useEffect(() => {
    const following = new AbortController();
    void followAgentLogs(organisationId, publicId, store, following.signal);
    return () => following.abort();
  }, [organisationId, publicId, store]);
  return <AgentLogsStoreContext value={store}>{children}</AgentLogsStoreContext>;
};

/** Whether the logs are being heard, and why not when they aren't. */
export const AgentLogsLink: FC<ComponentProps<'span'>> = props => {
  const store = useAgentLogsStore();
  const link = useSelector(store, state => state.context.link);
  const failure = useSelector(store, state => state.context.failure);
  if (link === 'following') {
    return (
      <StatusLabel status="ok" {...props}>
        Following
      </StatusLabel>
    );
  }
  if (link === 'connecting') {
    return (
      <StatusLabel status="unknown" {...props}>
        Connecting
      </StatusLabel>
    );
  }
  return (
    <StatusLabel status="degraded" title={failure ?? undefined} {...props}>
      Lost the connector, trying again
    </StatusLabel>
  );
};

/** Whether every line is shown, or only warnings and errors. */
export const AgentLogsFilter: FC<Omit<ComponentProps<typeof ToggleGroup>, 'value' | 'onValueChange'>> = props => {
  const store = useAgentLogsStore();
  const showing = useSelector(store, state => state.context.showing);
  return (
    <ToggleGroup
      aria-label="Which lines to show"
      value={[showing]}
      onValueChange={values => {
        // Pressing the one that is on would leave none: it stays.
        const next = values[0];
        if (next === 'all' || next === 'problems') store.trigger.show({ showing: next });
      }}
      variant="outline"
      size="sm"
      {...props}
    >
      <ToggleGroupItem value="all">Everything</ToggleGroupItem>
      <ToggleGroupItem value="problems">Warnings and errors</ToggleGroupItem>
    </ToggleGroup>
  );
};

/** The levels shown when only problems are. */
const PROBLEMS = new Set<AgentLogLine['level']>(['warning', 'error', 'fatal']);

function shownLines(lines: AgentLogLine[], showing: AgentLogsShowing): AgentLogLine[] {
  if (showing === 'all') return lines;
  return lines.filter(line => PROBLEMS.has(line.level));
}

/**
 * The lines heard, oldest first, kept scrolled to the newest while the reader is there; scrolling up stays put, with a
 * button back down.
 */
export const AgentLogsLines: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  const store = useAgentLogsStore();
  const lines = useSelector(store, state => state.context.lines);
  const showing = useSelector(store, state => state.context.showing);
  const link = useSelector(store, state => state.context.link);
  const shown = shownLines(lines, showing);
  return (
    <div className={cn('relative h-96 rounded-md border bg-muted/30', className)} {...props}>
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <MessageScroller>
          <MessageScrollerViewport aria-label="Connector logs">
            <MessageScrollerContent className="gap-0 py-2 font-mono text-custom-12">
              {shown.length === 0 && (
                <p className="px-3 text-muted-foreground">
                  {link === 'following' ? 'Nothing logged yet.' : 'Waiting for the connector…'}
                </p>
              )}
              {shown.map(line => (
                <MessageScrollerItem
                  key={line.sequence}
                  messageId={String(line.sequence)}
                  className="[contain-intrinsic-size:auto_1.25rem]"
                >
                  <AgentLogLineRow line={line} />
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
    </div>
  );
};

const levelColours = {
  trace: 'text-muted-foreground',
  debug: 'text-muted-foreground',
  info: 'text-custom-text-secondary',
  warning: 'text-amber-600 dark:text-amber-400',
  error: 'text-destructive',
  fatal: 'text-destructive font-semibold'
} satisfies Record<AgentLogLine['level'], string>;

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

interface AgentLogLineRowProps {
  line: AgentLogLine;
}

/** One line: when, how bad, where from, and what it said. */
const AgentLogLineRow: FC<AgentLogLineRowProps> = ({ line }) => {
  const at = new Date(line.timestamp);
  return (
    <div className="flex gap-3 px-3 py-0.5 hover:bg-muted/60">
      <time dateTime={at.toISOString()} title={at.toLocaleString()} className="shrink-0 text-muted-foreground">
        {timeFormat.format(at)}
      </time>
      <span className={cn('w-14 shrink-0 uppercase', levelColours[line.level])}>{line.level}</span>
      <span className="w-36 shrink-0 truncate text-muted-foreground" title={line.category}>
        {line.category}
      </span>
      <span className="min-w-0 break-words whitespace-pre-wrap">{line.message}</span>
    </div>
  );
};
