import { useEffect, type ComponentProps, type FC, type ReactNode } from 'react';
import { useSelector, useStore } from '@xstate/store-react';
import { CheckCircleIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { Progress } from '@conservationtv/ui/components/progress';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import { activityItems, type ActivityItem } from '@/components/agents/agent-activity-items';
import { followAgentActivity } from '@/components/agents/agent-activity-stream';
import { useOrganisationId } from '@/hooks/use-organisation';
import { agentActivityStoreConfig, AgentActivityStoreContext, useAgentActivityStore } from '@/stores/agent-activity';

// What an agent is doing as it does it, followed from this browser over iroh (agent-activity-stream.ts): what it is
// downloading and how far it has got, and each runtime it has been asked to run coming up, or failing and why.
// `AgentActivity` follows it for as long as it is rendered and shares what it hears with the parts placed inside it.
//
//   <AgentActivity publicId={…}>
//     <AgentActivityList />
//     <AgentActivityStreaming>{what to show once its output goes out}</AgentActivityStreaming>
//   </AgentActivity>

export interface AgentActivityProps {
  /** The agent's device's public ID: its iroh endpoint ID. */
  publicId: string;
  children: ReactNode;
}

/** Follows what the agent is doing while it is rendered, for the parts inside it to show. */
export const AgentActivity: FC<AgentActivityProps> = ({ publicId, children }) => {
  const organisationId = useOrganisationId();
  const store = useStore(agentActivityStoreConfig);
  useEffect(() => {
    const following = new AbortController();
    void followAgentActivity(organisationId, publicId, store, following.signal);
    return () => following.abort();
  }, [organisationId, publicId, store]);
  return <AgentActivityStoreContext value={store}>{children}</AgentActivityStoreContext>;
};

interface NoteProps {
  /** Whether something is still going on, which a spinner says. */
  working?: boolean;
  children: ReactNode;
}

/** A line of the list that isn't one of the agent's: the state of following it, or that it has nothing to do. */
const Note: FC<NoteProps> = ({ working = false, children }) => (
  <li className="flex items-center gap-2 text-custom-13 text-custom-text-secondary" role="status">
    {working && <Spinner className="size-3.5" />}
    {children}
  </li>
);

/** What following the agent amounts to while nothing it does is shown, and whether something is still going on. */
interface LinkNote {
  working: boolean;
  text: string;
}

/** Why nothing the agent does is shown: it isn't heard yet, or any more, or it has nothing to do. */
function useLinkNote(): LinkNote {
  const store = useAgentActivityStore();
  const link = useSelector(store, state => state.context.link);
  const failure = useSelector(store, state => state.context.failure);
  if (link === 'connecting') return { working: true, text: 'Reaching the connector…' };
  if (link === 'unsupported') {
    return {
      working: false,
      text: 'This connector is too old to say what it is doing. Update it to follow along here.'
    };
  }
  if (link === 'lost') return { working: true, text: `Lost the connector (${failure}), trying again…` };
  return { working: false, text: 'Nothing to set up right now.' };
}

/** Why nothing the agent does is listed, as a line of the list. */
const NothingHeard: FC = () => {
  const note = useLinkNote();
  return <Note working={note.working}>{note.text}</Note>;
};

/** What the agent is doing and whether anything is still unheard: its lines, and whether to say why. */
function useActivity() {
  const store = useAgentActivityStore();
  const snapshot = useSelector(store, state => state.context.snapshot);
  const lost = useSelector(store, state => state.context.link === 'lost');
  const items = snapshot ? activityItems(snapshot) : [];
  return { items, unheard: items.length === 0 || lost };
}

/** Each thing the agent is doing, as it changes; or why there is nothing to show. */
export const AgentActivityList: FC<ComponentProps<'ul'>> = ({ className, ...props }) => {
  const { items, unheard } = useActivity();
  return (
    <ul className={cn('flex flex-col gap-2.5', className)} aria-live="polite" {...props}>
      {items.map(item => (
        <ActivityLine key={item.id} item={item} />
      ))}
      {unheard && <NothingHeard />}
    </ul>
  );
};

interface StateIconProps {
  state: ActivityItem['state'];
}

/** The icon for how a line is going. */
const StateIcon: FC<StateIconProps> = ({ state }) => {
  if (state === 'done') return <CheckCircleIcon weight="fill" className="size-4 shrink-0 text-primary" />;
  if (state === 'failed') return <WarningCircleIcon weight="fill" className="size-4 shrink-0 text-destructive" />;
  return <Spinner className="size-4 shrink-0 text-custom-text-secondary" />;
};

interface ActivityLineProps {
  item: ActivityItem;
}

/** One thing the agent is doing: what, how it is going, why it failed, and a bar while it downloads. */
const ActivityLine: FC<ActivityLineProps> = ({ item }) => {
  const percent = item.progress ?? null;
  return (
    <li className="flex flex-col gap-1.5">
      <span className="flex items-center gap-2 text-custom-13 text-foreground">
        <StateIcon state={item.state} />
        {item.title}
        {percent !== null && <span className="text-custom-text-secondary tabular-nums">{percent}%</span>}
      </span>
      {item.detail && (
        <span
          className={cn(
            'pl-6 text-custom-12',
            item.state === 'failed' ? 'text-destructive' : 'text-custom-text-secondary'
          )}
        >
          {item.detail}
        </span>
      )}
      {item.progress !== undefined && <Progress value={percent} className="pl-6" />}
    </li>
  );
};

export interface AgentActivityStreamingProps {
  children: ReactNode;
}

/** Its children once the agent says its output is streaming, and nothing until then. */
export const AgentActivityStreaming: FC<AgentActivityStreamingProps> = ({ children }) => {
  const store = useAgentActivityStore();
  const streaming = useSelector(store, state => state.context.snapshot?.system.obs.runtime.streaming === 'streaming');
  return streaming ? children : null;
};

/** What a line says in words, for its tooltip: what, how far, and why it failed. */
function describe(item: ActivityItem): string {
  const percent = item.progress === undefined || item.progress === null ? '' : ` · ${item.progress}%`;
  return item.detail ? `${item.title}${percent}: ${item.detail}` : `${item.title}${percent}`;
}

interface StatusIconProps {
  state: ActivityItem['state'];
  /** What it means, shown on hover and focus. */
  label: string;
}

/** One icon, saying what it means in a tooltip. */
const StatusIcon: FC<StatusIconProps> = ({ state, label }) => (
  <Tooltip>
    <TooltipTrigger render={<span role="img" tabIndex={0} aria-label={label} className="inline-flex" />}>
      <StateIcon state={state} />
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
);

/**
 * The compact form of the list: an icon for each thing the agent is doing, what it is in a tooltip, or a single one
 * saying why there is nothing to show.
 */
export const AgentActivityIcons: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  const { items, unheard } = useActivity();
  const note = useLinkNote();
  return (
    <div className={cn('flex items-center gap-2', className)} aria-live="polite" {...props}>
      {items.map(item => (
        <StatusIcon key={item.id} state={item.state} label={describe(item)} />
      ))}
      {unheard && <StatusIcon state={note.working ? 'working' : 'done'} label={note.text} />}
    </div>
  );
};
