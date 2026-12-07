import { useState, type ComponentProps, type FC } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { cn } from '@conservationtv/ui/lib/utils';

import { useSignalFocus, useSignalMap, useSignalTopology } from '@/components/signal/signal-context';
import { useLinkRoutes } from '@/components/signal/signal-link-routes';
import { portsOf, trunksOf, type Port, type RoutedLink, type Trunk } from '@/components/signal/signal-link-routing';
import { arrival, intro } from '@/components/signal/signal-motion';
import type { SignalStatus } from '@/components/signal/signal-system';

const EASING = 'transition-[stroke,opacity] duration-300';

const linkStroke = {
  ok: 'stroke-custom-connection',
  unknown: 'stroke-custom-connection',
  degraded: 'stroke-custom-warning',
  failing: 'stroke-destructive',
  affected: 'stroke-destructive/40',
  idle: 'stroke-custom-connection',
  off: 'stroke-custom-connection'
} satisfies Record<SignalStatus, string>;

interface DrawnWireProps {
  wire: ComponentProps<'path'>;
  plain: boolean;
  delay: number;
  duration: number;
}

const DrawnWire: FC<DrawnWireProps> = ({ wire, plain, delay, duration }) => {
  const [drawn, setDrawn] = useState(plain);
  const { d, fill, strokeWidth, className } = wire;
  return (
    <motion.g
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.2, delay } }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
    >
      {drawn ? (
        <path {...wire} />
      ) : (
        <motion.path
          d={d}
          fill={fill}
          strokeWidth={strokeWidth}
          className={className}
          initial={{ pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration, delay, ease: [0.45, 0, 0.2, 1] }}
          onAnimationComplete={() => setDrawn(true)}
        />
      )}
    </motion.g>
  );
};

interface SignalWireProps {
  route: RoutedLink;
  dimmed: boolean;
  followed: boolean;
}

const isCut = (route: RoutedLink) =>
  route.link.off === true || route.link.status === 'failing' || route.link.status === 'affected';

const SignalWire: FC<SignalWireProps> = ({ route, dimmed, followed }) => {
  const { settled } = useSignalMap();
  const { link } = route;
  const dashed = isCut(route);
  const first = route.stubs === undefined ? intro.onward : intro.feeds;
  const timing = settled ? arrival.link : first;
  const wire = {
    d: followed ? route.path : (route.stubs ?? route.path),
    fill: 'none',
    strokeWidth: dimmed ? 1 : 1.25,
    strokeDasharray: dashed ? '3 3' : undefined,
    className: cn(link.off ? 'stroke-custom-connection' : linkStroke[link.status], dimmed && 'opacity-20', EASING)
  };
  return <DrawnWire wire={wire} plain={dashed} delay={timing.delay} duration={timing.duration} />;
};

interface SignalPortProps {
  port: Port;
}

const SignalPort: FC<SignalPortProps> = ({ port }) => {
  const { settled } = useSignalMap();
  return (
    <motion.g
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: settled ? arrival.ports : intro.ports }}
      exit={{ opacity: 0, transition: { duration: 0.12 } }}
    >
      <circle
        key={port.key}
        cx={port.x}
        cy={port.y}
        r={3}
        className={cn('fill-foreground/70 stroke-background', port.dimmed && 'opacity-20', EASING)}
        strokeWidth={1.5}
      />
    </motion.g>
  );
};

interface SignalTrunkProps {
  trunk: Trunk;
  dimmed: boolean;
}

const SignalTrunk: FC<SignalTrunkProps> = ({ trunk, dimmed }) => {
  const { settled } = useSignalMap();
  return (
    <motion.g initial={{ opacity: 0 }} animate={{ opacity: 1, transition: settled ? arrival.ports : intro.ports }}>
      <path
        d={`M${String(trunk.x)},${String(trunk.top)}V${String(trunk.bottom)}`}
        fill="none"
        strokeWidth={1.25}
        className={cn('stroke-custom-connection', dimmed && 'opacity-20', EASING)}
      />
    </motion.g>
  );
};

export const SignalLinks: FC = () => {
  const topology = useSignalTopology();
  const focus = useSignalFocus();
  const routes = useLinkRoutes(topology.links);
  const off = (id: string) => focus.path !== null && !focus.path.has(id);
  const dimmed = (route: RoutedLink) => off(route.link.from) || off(route.link.to);
  const picking = routes.some(dimmed);
  const ordered = [...routes].sort((a, b) => Number(dimmed(b)) - Number(dimmed(a)));
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 size-full overflow-visible">
      {trunksOf(routes).map(trunk => (
        <SignalTrunk key={trunk.key} trunk={trunk} dimmed={picking} />
      ))}
      <AnimatePresence>
        {ordered.map(route => (
          <SignalWire
            key={[route.link.from, route.link.to, ...route.link.via].join('-')}
            route={route}
            dimmed={dimmed(route)}
            followed={picking && !dimmed(route)}
          />
        ))}
      </AnimatePresence>
      <AnimatePresence>
        {portsOf(routes, dimmed).map(port => (
          <SignalPort key={port.owner} port={port} />
        ))}
      </AnimatePresence>
    </svg>
  );
};
