import { useLayoutEffect, useRef, useState, type FC, type ReactNode } from 'react';
import {
  BroadcastIcon,
  CloudIcon,
  FilmStripIcon,
  HardDrivesIcon,
  NetworkIcon,
  TwitchLogoIcon,
  VideoCameraIcon
} from '@phosphor-icons/react';
import { cn } from '@conservationtv/ui/lib/utils';

import {
  isDown,
  type NodeKind,
  type NodeStatus,
  type Topology,
  type TopologyNode
} from '@/components/streams/topology';

interface Connector {
  id: string;
  path: string;
  x: number;
  y: number;
  parentId: string;
}

interface Placement {
  parent: DOMRect;
  parentRow: DOMRect;
  child: DOMRect;
  origin: DOMRect;
}

const CORNER = 6;
const DROP_PX = 14;
const PORT_CLEARANCE_PX = 8;
const INDENT_REM = 1.75;

export interface TopologyDiagramProps {
  topology: Topology;
  statuses: Map<string, NodeStatus>;
}

export const TopologyDiagram: FC<TopologyDiagramProps> = ({ topology, statuses }) => {
  const { containerRef, register, registerRow, connectors } = useConnectors(topology, routeBetween);
  return (
    <div className="overflow-x-auto">
      <div ref={containerRef} className="relative flex min-w-max gap-12">
        <Connectors connectors={connectors} statuses={statuses} />
        {topology.sections.map(section => (
          <section key={section.networkId ?? 'internet'} className="flex shrink-0 flex-col gap-2 last:flex-1">
            <SectionHeading label={section.label} network={section.networkId !== null} />
            {section.nodes.map(node => (
              <div
                key={node.id}
                ref={registerRow(node.id)}
                className="flex w-fit items-center gap-1"
                style={{ paddingLeft: `${node.indent * INDENT_REM}rem` }}
              >
                <NodePill ref={register(node.id)} node={node} status={statuses.get(node.id) ?? 'unknown'} />
                {node.recording && <RecordingLabel status={statuses.get(node.id) ?? 'unknown'} />}
                {node.off && <OffLabel />}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
};

function useConnectors(topology: Topology, route: (placement: Placement) => ConnectorRoute) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pills = useRef(new Map<string, HTMLElement>());
  const rows = useRef(new Map<string, HTMLElement>());
  const [connectors, setConnectors] = useState<Connector[]>([]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      const origin = container.getBoundingClientRect();
      const next = topology.nodes.flatMap((node): Connector[] => {
        const from = node.parentId ? pills.current.get(node.parentId) : undefined;
        const fromRow = node.parentId ? rows.current.get(node.parentId) : undefined;
        const to = pills.current.get(node.id);
        if (!node.parentId || !from || !fromRow || !to) return [];
        const routed = route({
          parent: from.getBoundingClientRect(),
          parentRow: fromRow.getBoundingClientRect(),
          child: to.getBoundingClientRect(),
          origin
        });
        return [{ id: node.id, parentId: node.parentId, ...routed }];
      });
      setConnectors(next);
    };
    measure();
    // Labels change width as the font loads, and the card as the window resizes.
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const element of [...pills.current.values(), ...rows.current.values()]) observer.observe(element);
    return () => observer.disconnect();
  }, [topology, route]);

  const register = (id: string) => (element: HTMLElement | null) => {
    if (element) pills.current.set(id, element);
    else pills.current.delete(id);
  };
  const registerRow = (id: string) => (element: HTMLElement | null) => {
    if (element) rows.current.set(id, element);
    else rows.current.delete(id);
  };
  return { containerRef, register, registerRow, connectors };
}

interface ConnectorRoute {
  path: string;
  x: number;
  y: number;
}

function routeBetween(placement: Placement): ConnectorRoute {
  return placement.child.left >= placement.parent.right ? routeAcross(placement) : routeDown(placement);
}

function routeAcross({ parent, parentRow, child, origin }: Placement): ConnectorRoute {
  const clearance = parentRow.right > parent.right ? PORT_CLEARANCE_PX : 0;
  const x1 = Math.min(parentRow.right + clearance, child.left) - origin.left;
  const y1 = parent.top + parent.height / 2 - origin.top;
  const x2 = child.left - origin.left;
  const y2 = child.top + child.height / 2 - origin.top;
  return { path: connectorPath(x1, y1, x2, y2), x: x1, y: y1 };
}

function routeDown({ parent, child, origin }: Placement): ConnectorRoute {
  const x = parent.left + DROP_PX - origin.left;
  const y1 = parent.bottom - origin.top;
  const x2 = child.left - origin.left;
  const y2 = child.top + child.height / 2 - origin.top;
  const corner = Math.min(CORNER, (y2 - y1) / 2, (x2 - x) / 2);
  return { path: `M${x},${y1}V${y2 - corner}Q${x},${y2} ${x + corner},${y2}H${x2}`, x, y: y1 };
}

interface ConnectorsProps {
  connectors: Connector[];
  statuses: Map<string, NodeStatus>;
}

const Connectors: FC<ConnectorsProps> = ({ connectors, statuses }) => {
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full overflow-visible">
      {connectors.map(connector => {
        const status = statuses.get(connector.id) ?? 'unknown';
        return (
          <path
            key={connector.id}
            d={connector.path}
            fill="none"
            strokeWidth={1}
            className={connectorStroke[status]}
            strokeDasharray={isDown(status) ? '2 3' : undefined}
          />
        );
      })}
      {uniqueBy(connectors, connector => `${connector.x},${connector.y}`).map(connector => (
        <circle
          key={`port-${connector.id}`}
          cx={connector.x}
          cy={connector.y}
          r={3.5}
          strokeWidth={1}
          className={cn('fill-background', connectorStroke[statuses.get(connector.parentId) ?? 'unknown'])}
        />
      ))}
    </svg>
  );
};

const connectorStroke = {
  ok: 'stroke-border',
  unknown: 'stroke-border',
  degraded: 'stroke-amber-500',
  failing: 'stroke-destructive',
  affected: 'stroke-destructive/40',
  idle: 'stroke-border',
  off: 'stroke-border'
} satisfies Record<NodeStatus, string>;

function connectorPath(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(y2 - y1) < 1) return `M${x1},${y1}H${x2}`;
  const middle = x1 + (x2 - x1) / 2;
  const direction = Math.sign(y2 - y1);
  const corner = Math.min(CORNER, Math.abs(y2 - y1) / 2, (x2 - x1) / 2);
  return [
    `M${x1},${y1}`,
    `H${middle - corner}`,
    `Q${middle},${y1} ${middle},${y1 + corner * direction}`,
    `V${y2 - corner * direction}`,
    `Q${middle},${y2} ${middle + corner},${y2}`,
    `H${x2}`
  ].join('');
}

function uniqueBy<Item>(items: Item[], key: (item: Item) => string): Item[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

interface SectionHeadingProps {
  label: string;
  network: boolean;
}

const SectionHeading: FC<SectionHeadingProps> = ({ label, network }) => {
  return (
    <div className="flex items-center gap-2 pb-1 text-custom-13 text-foreground">
      {network && <NetworkIcon className="size-4 text-custom-icon-stream" aria-hidden="true" />}
      <span className="shrink-0">{label}</span>
      <span
        aria-hidden="true"
        className="ml-2 h-2 flex-1 translate-y-1 rounded-tr-sm border-t border-r border-border"
      />
    </div>
  );
};

const kindIcons = {
  camera: <VideoCameraIcon weight="fill" aria-hidden="true" />,
  server: <HardDrivesIcon aria-hidden="true" />,
  cloud: <CloudIcon aria-hidden="true" />,
  programme: <FilmStripIcon aria-hidden="true" />,
  twitch: <TwitchLogoIcon aria-hidden="true" />,
  channel: <BroadcastIcon aria-hidden="true" />
} satisfies Record<NodeKind, ReactNode>;

const statusDescriptions = {
  ok: 'healthy',
  unknown: 'not reported yet',
  degraded: 'degraded',
  failing: 'failing',
  affected: 'affected by a failure upstream',
  idle: 'idle: nothing is asking for it',
  off: 'switched off'
} satisfies Record<NodeStatus, string>;

interface NodePillProps {
  ref: (element: HTMLElement | null) => void;
  node: TopologyNode;
  status: NodeStatus;
}

const pillStyles = {
  ok: 'border-border text-foreground [&_svg]:text-custom-icon-stream',
  unknown: 'border-border text-foreground [&_svg]:text-custom-icon-stream',
  degraded: 'border-amber-500 text-foreground [&_svg]:text-custom-icon-stream',
  failing: 'border-dashed border-destructive bg-destructive-subtle text-destructive shadow-none',
  affected: 'border-dashed border-destructive/40 text-destructive/50 shadow-none',
  idle: 'border-border text-custom-text-secondary [&_svg]:text-custom-icon-stream',
  off: 'border-dashed border-border text-custom-text-secondary shadow-none'
} satisfies Record<NodeStatus, string>;

const NodePill: FC<NodePillProps> = ({ ref, node, status }) => {
  return (
    <div
      ref={ref}
      className={cn(
        'relative inline-flex h-8 items-center gap-2 rounded-lg border bg-card px-3 text-custom-13 whitespace-nowrap shadow-[0_0_6px_0_var(--custom-surface-shadow)] [&_svg]:size-4 [&_svg]:shrink-0',
        pillStyles[status],
        node.off && 'border-dashed text-muted-foreground shadow-none [&_svg]:text-muted-foreground'
      )}
    >
      {kindIcons[node.kind]}
      <span>{node.label}</span>
      <span className="sr-only">: {node.off ? 'switched off' : statusDescriptions[status]}</span>
    </div>
  );
};

const OffLabel: FC = () => {
  return (
    <span
      aria-hidden="true"
      className="inline-flex items-center gap-1.5 pl-2 text-custom-10 font-semibold tracking-(--tracking-custom-label) text-muted-foreground uppercase"
    >
      Off
    </span>
  );
};

interface RecordingLabelProps {
  status: NodeStatus;
}

const RecordingLabel: FC<RecordingLabelProps> = ({ status }) => {
  const stopped = isDown(status);
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 pl-2 text-custom-10 font-semibold tracking-(--tracking-custom-label) uppercase',
        stopped ? 'text-destructive/60' : 'text-custom-recording'
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {stopped ? 'Not recording' : 'Recording'}
    </span>
  );
};
