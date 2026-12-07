import type { SignalLink } from '@/components/signal/signal-topology';

export interface Point {
  x: number;
  y: number;
}

interface OwnedPoint extends Point {
  owner: string;
}

interface Run {
  x: number;
  top: number;
  bottom: number;
}

export interface RoutedLink {
  link: SignalLink;
  /** The whole of it, end to end. */
  path: string;
  start: Point;
  end: Point;
  joins: OwnedPoint[];
  stubs?: string;
  runs: Run[];
}

export interface Waypoint {
  id: string;
  box: DOMRect;
  lifted: boolean;
}

export type Gather = 'left' | 'right' | 'both' | undefined;

const curve = (a: Point, b: Point) => {
  const middle = (a.x + b.x) / 2;
  return `C${String(middle)},${String(a.y)} ${String(middle)},${String(b.y)} ${String(b.x)},${String(b.y)}`;
};

export function routeAcross(link: SignalLink, from: DOMRect, to: DOMRect, origin: DOMRect): RoutedLink {
  const leftward = from.left > to.left;
  const start = {
    x: (leftward ? from.left - 8 : from.right + 8) - origin.left,
    y: from.top + from.height / 2 - origin.top
  };
  const end = { x: (leftward ? to.right + 8 : to.left - 8) - origin.left, y: to.top + to.height / 2 - origin.top };
  return { link, path: `M${String(start.x)},${String(start.y)}${curve(start, end)}`, start, end, joins: [], runs: [] };
}

interface RailRoute {
  link: SignalLink;
  from: DOMRect;
  to: DOMRect;
  waypoints: Waypoint[];
  origin: DOMRect;
  gather: Gather;
  step: number;
  rails: DOMRect[];
}

const STAGGER = 20;

export function routeAlongRail({ link, from, to, waypoints, origin, gather, step, rails }: RailRoute): RoutedLink {
  const centreX = (box: DOMRect) => box.left + box.width / 2 - origin.left;
  const centreY = (box: DOMRect) => box.top + box.height / 2 - origin.top;
  const facing = (node: DOMRect, x: number) => (centreX(node) > x ? node.left - 8 : node.right + 8) - origin.left;
  const rail = waypoints[waypoints.length - 1].box;
  const railId = waypoints[waypoints.length - 1].id;
  const railX = centreX(rail);
  const start = { x: facing(from, centreX(waypoints[0].box)), y: centreY(from) };
  const end = { x: facing(to, railX), y: centreY(to) };
  const above = (node: Point) => ({ x: railX, y: Math.max(rail.top - origin.top, node.y - 48) + step * STAGGER });
  const gathers = (node: DOMRect) => {
    const side = centreX(node) < railX ? 'left' : 'right';
    return gather === 'both' || side === gather;
  };
  const railXs = rails.map(centreX);
  const nearest = (x: number) => {
    const passed = railXs.filter(each => (x > railX ? each > railX && each < x : each < railX && each > x));
    return x > railX ? Math.max(railX, ...passed) : Math.min(railX, ...passed);
  };
  const onto = (node: Point, meet: Point) => {
    const turn = nearest(node.x);
    return curve(node, { x: turn, y: meet.y }) + (turn === railX ? '' : `H${String(railX)}`);
  };
  const joins: OwnedPoint[] = [];
  let point: Point = start;
  let own = `M${String(start.x)},${String(start.y)}`;
  if (gathers(from)) {
    point = above(start);
    own += onto(start, point);
    joins.push({ ...point, owner: `rail:${railId}:${link.from}` });
  }
  for (const join of waypoints.slice(0, -1)) {
    const level = { x: railX, y: centreY(join.box) };
    const next = join.lifted ? above(level) : level;
    own += point === start ? onto(start, next) : curve(point, next);
    joins.push({ ...next, owner: `join:${railId}:${join.id}` });
    point = next;
  }
  if (point === start) {
    own += `H${String(railX)}`;
    point = { x: railX, y: start.y };
    joins.push({ ...point, owner: `rail:${railId}:${link.from}` });
  }
  const leave = gathers(to) ? above(end) : { x: railX, y: end.y };
  joins.push({ ...leave, owner: `rail:${railId}:${link.to}` });
  const turn = nearest(end.x);
  const level = turn === railX ? '' : `H${String(turn)}`;
  const off = gathers(to)
    ? `M${String(leave.x)},${String(leave.y)}${level}${curve({ x: turn, y: leave.y }, end)}`
    : `M${String(railX)},${String(end.y)}H${String(end.x)}`;
  const along = `M${String(railX)},${String(point.y)}V${String(leave.y)}`;
  return {
    link,
    path: own + along + off,
    stubs: own + off,
    runs: [{ x: railX, top: Math.min(point.y, leave.y), bottom: Math.max(point.y, leave.y) }],
    start,
    end,
    joins
  };
}

export interface Port extends Point {
  key: string;
  owner: string;
  dimmed: boolean;
}

export function portsOf(routes: RoutedLink[], dimmed: (route: RoutedLink) => boolean): Port[] {
  const ports = new Map<string, Port>();
  const owners = new Set<string>();
  for (const route of routes) {
    const points: OwnedPoint[] = [
      { ...route.start, owner: `start:${route.link.from}` },
      { ...route.end, owner: `end:${route.link.to}` },
      ...route.joins
    ];
    for (const point of points) {
      const key = `${String(Math.round(point.x))},${String(Math.round(point.y))}`;
      const port = ports.get(key);
      if (port) port.dimmed &&= dimmed(route);
      else if (!owners.has(point.owner)) {
        owners.add(point.owner);
        ports.set(key, { key, owner: point.owner, x: point.x, y: point.y, dimmed: dimmed(route) });
      }
    }
  }
  return [...ports.values()];
}

export interface Trunk extends Run {
  key: string;
}

/** Each rail's trunk: one line from the highest thing on it to the lowest. */
export function trunksOf(routes: RoutedLink[]): Trunk[] {
  const trunks = new Map<number, Trunk>();
  for (const run of routes.flatMap(route => route.runs)) {
    const key = Math.round(run.x);
    const trunk = trunks.get(key) ?? { key: `trunk-${String(key)}`, x: run.x, top: run.top, bottom: run.bottom };
    trunk.top = Math.min(trunk.top, run.top);
    trunk.bottom = Math.max(trunk.bottom, run.bottom);
    trunks.set(key, trunk);
  }
  return [...trunks.values()];
}
