import { useEffect, useRef, useState, type FC, type PointerEvent, type ReactNode, type RefObject } from 'react';
import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowLineDownIcon,
  ArrowLineUpIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretUpIcon,
  XIcon
} from '@phosphor-icons/react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { convertFileSrc } from '@tauri-apps/api/core';
import { Button } from '@conservationtv/ui/components/button';
import { ButtonGroup } from '@conservationtv/ui/components/button-group';
import { Input } from '@conservationtv/ui/components/input';
import { Kbd } from '@conservationtv/ui/components/kbd';
import { Progress } from '@conservationtv/ui/components/progress';
import { cn } from '@conservationtv/ui/lib/utils';
import { message, useCommand, useRun } from './commands.ts';
import { Disclosure } from './disclosure.tsx';
import { Segmented } from './segmented.tsx';
import { ASPECT, FOV, SplatView } from './splat-view.ts';
import type { Cleanup, Info, Placed, Pose, SessionView, Surroundings, Up, View } from './view.ts';

// The scan editor, which takes the window while a scan is open: the fly-through view with its step buttons, and
// beside it the plan, the camera being placed (how it is made folded under Advanced) and the scan's cameras. The view is drawn here (splat-view.ts) and
// flown here; the app measures the scan and bakes the camera (src-tauri/src/scans.rs).

/** Metres per second walking (three times that with Shift), and degrees per second turning. */
const WALK = 1.5;
const TURN = 70;
/** One press of a step button. */
const STEP = 0.25;
const STEP_TURN = 15;
/** The plan's side, in its own units (it scales to the panel) and in pixels drawn. */
const PLAN_SIDE = 268;
const PLAN_PIXELS = 560;

type Key = 'forward' | 'back' | 'left' | 'right' | 'up' | 'down' | 'turnLeft' | 'turnRight';

const KEYS: Record<string, Key> = {
  KeyW: 'forward',
  ArrowUp: 'forward',
  KeyS: 'back',
  ArrowDown: 'back',
  KeyA: 'left',
  KeyD: 'right',
  KeyE: 'up',
  KeyQ: 'down',
  ArrowLeft: 'turnLeft',
  ArrowRight: 'turnRight'
};

/** The square the plan shows: its centre and side in metres. */
const planOf = (info: Info): { centre: [number, number]; metres: number } => ({
  centre: [(info.lo[0] + info.hi[0]) / 2, (info.lo[1] + info.hi[1]) / 2],
  metres: Math.max(info.hi[0] - info.lo[0], info.hi[1] - info.lo[1], 3) * 1.3
});

/** Moves `pose`: metres forward, right and up (along where it faces, level), and degrees turned right. */
const nudge = (pose: Pose, forward: number, right: number, up: number, turn: number): Pose => {
  const yaw = (pose.yaw * Math.PI) / 180;
  const [sin, cos] = [Math.sin(yaw), Math.cos(yaw)];
  const [x, y, z] = pose.position;
  return {
    position: [x + forward * sin + right * cos, y + forward * cos - right * sin, z + up],
    yaw: ((((pose.yaw + turn + 180) % 360) + 360) % 360) - 180,
    pitch: pose.pitch
  };
};

const tilt = (pose: Pose, degrees: number): Pose => ({
  ...pose,
  pitch: Math.min(89, Math.max(-89, pose.pitch + degrees))
});

interface ScanEditorProps {
  view: View;
  session: SessionView;
  /** A camera of the scan's to start on, to move it. */
  moving: number | null;
}

export const ScanEditor: FC<ScanEditorProps> = ({ session, moving }) => {
  const [pose, setPose] = useState<Pose>({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  const [surroundings, setSurroundings] = useState<Surroundings>('outdoors');
  const [cleanup, setCleanup] = useState<Cleanup>('off');
  const [faceSize, setFaceSize] = useState(2048);
  const [camera, setCamera] = useState<number | null>(null);
  const [name, setName] = useState(session.nextCameraName);
  const [scanName, setScanName] = useState(session.name);
  const [advanced, setAdvanced] = useState(false);
  const run = useRun();
  // Making a camera and turning the scan can be refused: the editor says why, beside the button.
  const make = useCommand('make_camera', { inline: true });
  const turn = useCommand('set_scan_up', { inline: true });
  const refused = make.isError ? make.error : turn.isError ? turn.error : null;
  const error = refused === null ? null : message(refused);
  const splat = useSplat(session, pose, surroundings, cleanup);
  const baking = session.baking !== null;
  const ready = session.info !== null && !baking;

  /** Turns to one of the scan's cameras, to move it, or (null) to a new one. */
  const pick = (placed: Placed | null) => {
    make.reset();
    turn.reset();
    if (placed === null) {
      setCamera(null);
      setName(session.nextCameraName);
      return;
    }
    setCamera(placed.id);
    setName(placed.title);
    setPose(placed.pose);
    setSurroundings(placed.surroundings);
    setCleanup(placed.cleanup);
    setFaceSize(placed.faceSize);
  };

  // Once the scan is measured (and again if it is turned another way up): start on the camera to move, or standing
  // where the scan is densest, with the surroundings it looks to have.
  const started = useRef<string | null>(null);
  useEffect(() => {
    const { info } = session;
    const key = info === null ? null : JSON.stringify(info);
    if (info === null || key === started.current) return;
    started.current = key;
    const placed = session.cameras.find(placed => placed.id === moving);
    if (placed !== undefined && camera === null) {
      pick(placed);
      return;
    }
    if (camera === null) {
      setPose({ position: [info.centre[0], info.centre[1], info.floor + 1.5], yaw: 0, pitch: 0 });
      setSurroundings(info.roofed ? 'indoors' : 'outdoors');
    }
  });

  // A new camera made, the editor is ready for the next; a moved one stays chosen, where it now is.
  const madeSerial = useRef(session.made?.serial ?? 0);
  useEffect(() => {
    const { made } = session;
    if (made === null || made.serial === madeSerial.current) return;
    madeSerial.current = made.serial;
    if (made.moved) pick(session.cameras.find(placed => placed.id === made.camera) ?? null);
    else pick(null);
  });

  // A new camera keeps the name the scan gives it as the scan is renamed, unless it was typed over.
  const nextName = useRef(session.nextCameraName);
  useEffect(() => {
    if (camera === null && name === nextName.current) setName(session.nextCameraName);
    nextName.current = session.nextCameraName;
  }, [session.nextCameraName, camera, name]);

  useFlying(setPose, ready);

  const step = (forward: number, right: number, up: number, turn: number, degrees: number) =>
    setPose(current => tilt(nudge(current, forward, right, up, turn), degrees));

  const label = baking ? 'Making the camera…' : camera !== null ? 'Move the camera here' : 'Create camera here';
  const shownError = error ?? (session.info !== null ? session.error : null);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
        <div className="flex items-center gap-2.5">
          <Button
            variant="ghost"
            size="sm"
            title="Back to the camera list"
            disabled={baking}
            onClick={() => run('close_scan')}
          >
            <CaretLeftIcon data-icon="inline-start" />
            Cameras
          </Button>
          <Input
            aria-label="Scan name"
            className="w-72"
            value={scanName}
            onChange={event => {
              setScanName(event.target.value);
              if (event.target.value.trim() !== '') {
                run('rename_scan', { dir: session.dir, name: event.target.value });
              }
            }}
          />
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <Picture session={session} splat={splat} pose={pose} setPose={setPose} />
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Steps title="Move">
            <StepButton help="Step forward (W or ↑)" disabled={!ready} onClick={() => step(STEP, 0, 0, 0, 0)}>
              <ArrowUpIcon />
            </StepButton>
            <StepButton help="Step back (S or ↓)" disabled={!ready} onClick={() => step(-STEP, 0, 0, 0, 0)}>
              <ArrowDownIcon />
            </StepButton>
            <StepButton help="Step left (A)" disabled={!ready} onClick={() => step(0, -STEP, 0, 0, 0)}>
              <ArrowLeftIcon />
            </StepButton>
            <StepButton help="Step right (D)" disabled={!ready} onClick={() => step(0, STEP, 0, 0, 0)}>
              <ArrowRightIcon />
            </StepButton>
          </Steps>
          <Steps title="Height">
            <StepButton help="Rise (E)" disabled={!ready} onClick={() => step(0, 0, STEP, 0, 0)}>
              <ArrowLineUpIcon />
            </StepButton>
            <StepButton help="Sink (Q)" disabled={!ready} onClick={() => step(0, 0, -STEP, 0, 0)}>
              <ArrowLineDownIcon />
            </StepButton>
          </Steps>
          <Steps title="Look">
            <StepButton help="Turn left (←)" disabled={!ready} onClick={() => step(0, 0, 0, -STEP_TURN, 0)}>
              <ArrowCounterClockwiseIcon />
            </StepButton>
            <StepButton help="Turn right (→)" disabled={!ready} onClick={() => step(0, 0, 0, STEP_TURN, 0)}>
              <ArrowClockwiseIcon />
            </StepButton>
            <StepButton help="Tilt up" disabled={!ready} onClick={() => step(0, 0, 0, 0, 5)}>
              <CaretUpIcon />
            </StepButton>
            <StepButton help="Tilt down" disabled={!ready} onClick={() => step(0, 0, 0, 0, -5)}>
              <CaretDownIcon />
            </StepButton>
          </Steps>
          <span className="flex-1" />
          <p
            className="flex items-center gap-1 text-xs text-muted-foreground/70"
            title="The picture is what the camera will show at its widest. Click the plan to jump somewhere."
          >
            Drag to look ·<Kbd>W</Kbd>
            <Kbd>A</Kbd>
            <Kbd>S</Kbd>
            <Kbd>D</Kbd>
            move ·<Kbd>Q</Kbd>
            <Kbd>E</Kbd>
            height ·<Kbd>Shift</Kbd>
            faster
          </p>
        </div>
      </div>
      <aside className="flex w-[300px] shrink-0 flex-col overflow-x-hidden border-l border-border">
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4">
          <Plan session={session} splat={splat} cleanup={cleanup} pose={pose} camera={camera} setPose={setPose} />
          {session.info !== null && <Where info={session.info} pose={pose} />}
          <hr className="border-border" />
          <p className="text-sm font-medium">{camera !== null ? 'Moving a camera' : 'New camera'}</p>
          <Labelled label="Name">
            <Input value={name} disabled={baking} onChange={event => setName(event.target.value)} />
          </Labelled>
          <Disclosure
            title="Advanced"
            summary={[
              surroundings === 'indoors' ? 'Indoors' : 'Outdoors',
              ...(cleanup === 'off' ? [] : [`${cleanup} clean-up`]),
              faceSize === 1024 ? 'quick' : faceSize === 4096 ? 'fine' : 'standard'
            ].join(' · ')}
            open={advanced}
            onOpenChange={setAdvanced}
            className="-my-1.5"
          >
            <div className="flex flex-col gap-3.5 pt-1.5 pb-2">
              <Labelled
                label="Around the scan"
                help="What the camera sees where the scan has nothing: sky outdoors, darkness in a room"
              >
                <Segmented
                  label="Around the scan"
                  options={[
                    { value: 'outdoors', label: 'Outdoors' },
                    { value: 'indoors', label: 'Indoors' }
                  ]}
                  value={surroundings}
                  onChange={setSurroundings}
                />
              </Labelled>
              <Labelled
                label="Clean-up"
                help="Hide the large soft blobs a phone scan leaves hanging in the air. Strong can also thin out fences and foliage."
              >
                <Segmented
                  label="Clean-up"
                  options={[
                    { value: 'off', label: 'Off' },
                    { value: 'light', label: 'Light' },
                    { value: 'strong', label: 'Strong' }
                  ]}
                  value={cleanup}
                  onChange={setCleanup}
                />
              </Labelled>
              <Labelled
                label="Detail"
                help="How finely the camera's surroundings are stored. Fine keeps a zoomed-in view sharp, takes about four times the disk space and memory, and is slower to make."
              >
                <Segmented
                  label="Detail"
                  options={[
                    { value: 1024, label: 'Quick' },
                    { value: 2048, label: 'Standard' },
                    { value: 4096, label: 'Fine' }
                  ]}
                  value={faceSize}
                  onChange={setFaceSize}
                />
              </Labelled>
              {/* Turning the scan would leave its cameras where they no longer are, so only before any. */}
              {session.cameras.length === 0 && (
                <Labelled
                  label="Which way is up"
                  help="If the scan appears on its side or upside down, try the others. Auto follows the file type's habit."
                >
                  <Segmented<Up>
                    label="Which way is up"
                    options={[
                      { value: 'auto', label: 'Auto' },
                      { value: 'y-up', label: 'Y up' },
                      { value: 'y-down', label: 'Y down' },
                      { value: 'z-up', label: 'Z up' }
                    ]}
                    value={session.up}
                    disabled={baking}
                    onChange={up => {
                      started.current = null;
                      turn.mutate({ up });
                    }}
                  />
                </Labelled>
              )}
            </div>
          </Disclosure>
          {session.cameras.length > 0 && (
            <>
              <hr className="border-border" />
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium">Cameras in this scan</p>
                {session.cameras.map(placed => {
                  const chosen = placed.id === camera;
                  return (
                    <div key={placed.id} className="flex items-center gap-1.5">
                      <p className={cn('min-w-0 flex-1 truncate text-xs', chosen && 'font-medium text-primary')}>
                        {placed.title}
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        title="Go to this camera's place, to move or re-aim it"
                        disabled={chosen || !ready}
                        onClick={() => pick(placed)}
                      >
                        {chosen ? 'Moving' : 'Move…'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Remove"
                        title="Stop and remove this camera"
                        disabled={baking}
                        onClick={() => {
                          if (chosen) pick(null);
                          run('remove_camera', { id: placed.id });
                        }}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
        <div className="flex flex-col gap-2 border-t border-border p-4">
          {shownError !== null && <p className="text-xs text-destructive select-text">{shownError}</p>}
          {session.made !== null && (
            <p className="text-xs text-emerald-600 dark:text-emerald-400">{session.made.text}</p>
          )}
          {baking && <Progress aria-label="Making the camera" value={((session.baking ?? 0) / 6) * 100} />}
          <Button
            size="lg"
            disabled={!ready}
            onClick={() => make.mutate({ request: { camera, name, pose, surroundings, cleanup, faceSize } })}
          >
            {label}
          </Button>
          {camera !== null && (
            <Button
              variant="ghost"
              title="Leave this camera where it is and place another"
              disabled={!ready}
              onClick={() => pick(null)}
            >
              Place a new camera instead
            </Button>
          )}
        </div>
      </aside>
    </div>
  );
};

/** The scan's view, drawn by Spark into a canvas once the app's copy of the file is there, following the editor. */
interface Splat {
  view: SplatView | null;
  canvas: RefObject<HTMLCanvasElement | null>;
  loaded: boolean;
  error: string | null;
}

/** Each view made, numbered: a scan loaded into one is no use to the next. */
let views = 0;

const useSplat = (session: SessionView, pose: Pose, surroundings: Surroundings, cleanup: Cleanup): Splat => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [made, setMade] = useState<{ view: SplatView; id: number } | null>(null);
  useEffect(() => {
    if (canvas.current === null) return;
    const view = new SplatView(canvas.current);
    views += 1;
    setMade({ view, id: views });
    return () => {
      view.dispose();
      setMade(null);
    };
  }, []);

  // The scan is loaded into the view once it and the app's copy of the file are there, and again if it is turned.
  const { file, axes } = session;
  const load = useQuery({
    queryKey: ['splat', made?.id, file, axes] as const,
    queryFn:
      made === null || file === null
        ? skipToken
        : async () => {
            await made.view.load(convertFileSrc(file), file, axes);
            return true;
          },
    gcTime: 0
  });
  const view = made?.view ?? null;
  const loaded = load.isSuccess;

  useEffect(() => view?.setPose(pose), [view, pose]);
  useEffect(() => view?.setSurroundings(surroundings), [view, surroundings]);
  useEffect(() => view?.setCleanup(cleanup), [view, cleanup, loaded]);
  return {
    view,
    canvas,
    loaded,
    error: load.isError ? `The scan can't be drawn: ${message(load.error)}` : null
  };
};

/** Holding the movement keys flies the view, smoothly, at a pace that doesn't depend on the frame rate. */
const useFlying = (setPose: (change: (pose: Pose) => Pose) => void, enabled: boolean) => {
  useEffect(() => {
    if (!enabled) return;
    const held = new Set<Key>();
    let fast = false;
    let frame = 0;
    let last = 0;
    const axis = (plus: Key, minus: Key) => Number(held.has(plus)) - Number(held.has(minus));
    const tick = (now: number) => {
      const seconds = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const pace = (fast ? 3 : 1) * WALK * seconds;
      setPose(pose =>
        nudge(
          pose,
          axis('forward', 'back') * pace,
          axis('right', 'left') * pace,
          axis('up', 'down') * pace,
          axis('turnRight', 'turnLeft') * TURN * seconds
        )
      );
      frame = held.size > 0 ? requestAnimationFrame(tick) : 0;
    };
    // Keys go to the view, not to a field being typed in.
    const typing = (event: KeyboardEvent) =>
      event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]') !== null;
    const down = (event: KeyboardEvent) => {
      fast = event.shiftKey;
      const key = KEYS[event.code];
      if (key === undefined || event.metaKey || event.ctrlKey || event.altKey || typing(event)) return;
      event.preventDefault();
      held.add(key);
      if (frame === 0) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    const up = (event: KeyboardEvent) => {
      fast = event.shiftKey;
      const key = KEYS[event.code];
      if (key !== undefined) held.delete(key);
    };
    // A window that loses focus hears no key releases: stop moving.
    const blur = () => held.clear();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [setPose, enabled]);
};

interface PictureProps {
  session: SessionView;
  splat: Splat;
  pose: Pose;
  setPose: (pose: Pose) => void;
}

/** The view, 16:9 and as large as fits. Dragging it turns the view: the scene follows the pointer. */
const Picture: FC<PictureProps> = ({ session, splat, pose, setPose }) => {
  const box = useRef<HTMLDivElement>(null);
  const look = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null);
  const { view } = splat;
  useEffect(() => {
    const element = box.current;
    if (element === null || view === null) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      view.resize(Math.round(width), Math.round(height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [view]);

  const ready = splat.loaded && session.info !== null;
  const status =
    splat.error ??
    (session.info === null && session.error !== null ? session.error : !ready ? 'Opening the scan…' : null);

  const down = (event: PointerEvent) => {
    if (!ready) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    look.current = { x: event.clientX, y: event.clientY, yaw: pose.yaw, pitch: pose.pitch };
    // Keys go to the view, not whichever control was last pressed.
    (document.activeElement as HTMLElement | null)?.blur();
  };
  const move = (event: PointerEvent) => {
    const from = look.current;
    if (from === null) return;
    const degrees = FOV / event.currentTarget.clientWidth;
    setPose({
      ...pose,
      yaw: from.yaw - (event.clientX - from.x) * degrees,
      pitch: Math.min(89, Math.max(-89, from.pitch + (event.clientY - from.y) * degrees))
    });
  };

  return (
    <div
      ref={box}
      className="relative max-h-full w-full overflow-hidden rounded-lg bg-black"
      style={{ aspectRatio: ASPECT, maxWidth: `calc((100dvh - 12rem) * ${ASPECT})` }}
    >
      <canvas
        ref={splat.canvas}
        className={cn('absolute inset-0 size-full', ready ? 'cursor-grab active:cursor-grabbing' : 'invisible')}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={() => (look.current = null)}
        onPointerCancel={() => (look.current = null)}
        onWheel={event => ready && setPose(nudge(pose, -event.deltaY * 0.01, 0, 0, 0))}
      />
      {status !== null && (
        <p
          className={cn(
            'absolute inset-0 flex items-center justify-center p-6 text-center text-xs select-text',
            splat.error !== null || session.error !== null ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {status}
        </p>
      )}
    </div>
  );
};

interface PlanProps {
  session: SessionView;
  splat: Splat;
  cleanup: Cleanup;
  pose: Pose;
  camera: number | null;
  setPose: (change: (pose: Pose) => Pose) => void;
}

/** The scan from above, north (+Y) up, with the view and the scan's cameras marked. A press puts the view there. */
const Plan: FC<PlanProps> = ({ session, splat, cleanup, pose, camera, setPose }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { info } = session;
  useEffect(() => {
    if (canvas.current === null || splat.view === null || !splat.loaded || info === null) return;
    const { centre, metres } = planOf(info);
    // A plan cut at head height shows a room's floor and furniture, not its ceiling.
    splat.view.drawPlan(canvas.current, centre, metres, info.floor + 1.8);
  }, [splat.view, splat.loaded, info, cleanup]);

  const place = (event: PointerEvent<SVGSVGElement>) => {
    if (info === null || !splat.loaded) return;
    const { centre, metres } = planOf(info);
    const rect = event.currentTarget.getBoundingClientRect();
    const x = centre[0] + ((event.clientX - rect.left) / rect.width - 0.5) * metres;
    const y = centre[1] + (0.5 - (event.clientY - rect.top) / rect.height) * metres;
    setPose(current => ({ ...current, position: [x, y, current.position[2]] }));
  };

  const marker = (at: Pose, radius: number, className: string, key: string | number) => {
    if (info === null) return null;
    const { centre, metres } = planOf(info);
    const x = ((at.position[0] - centre[0]) / metres + 0.5) * PLAN_SIDE;
    const y = (0.5 - (at.position[1] - centre[1]) / metres) * PLAN_SIDE;
    if (x < 0 || x > PLAN_SIDE || y < 0 || y > PLAN_SIDE) return null;
    const yaw = (at.yaw * Math.PI) / 180;
    // A dot where the pose stands and smaller ones leading the way it faces.
    return (
      <g key={key} className={className}>
        {[
          [1, 0.45],
          [2, 0.35],
          [3, 0.25]
        ].map(([n, size]) => {
          const reach = radius + n * radius * 1.1;
          return (
            <circle
              key={n}
              cx={x + Math.sin(yaw) * reach}
              cy={y - Math.cos(yaw) * reach}
              r={radius * size}
              fill="currentColor"
            />
          );
        })}
        <circle cx={x} cy={y} r={radius + 1.5} fill="white" />
        <circle cx={x} cy={y} r={radius} fill="currentColor" />
      </g>
    );
  };

  return (
    <div className="relative aspect-square w-full shrink-0 overflow-hidden rounded-lg bg-muted">
      <canvas ref={canvas} width={PLAN_PIXELS} height={PLAN_PIXELS} className="absolute inset-0 size-full" />
      <svg
        className="absolute inset-0 size-full cursor-crosshair"
        viewBox={`0 0 ${PLAN_SIDE} ${PLAN_SIDE}`}
        onPointerDown={event => {
          event.currentTarget.setPointerCapture(event.pointerId);
          place(event);
        }}
        onPointerMove={event => event.buttons !== 0 && place(event)}
      >
        {session.cameras
          .filter(placed => placed.id !== camera)
          .map(placed => marker(placed.pose, 4, 'text-muted-foreground', placed.id))}
        {marker(pose, 6, 'text-orange-500', 'view')}
      </svg>
    </div>
  );
};

const Where: FC<{ info: Info; pose: Pose }> = ({ info, pose }) => {
  const { centre } = planOf(info);
  const [x, y, z] = pose.position;
  const facing = ((pose.yaw % 360) + 360) % 360;
  return (
    <p className="text-xs text-muted-foreground tabular-nums">
      {(z - info.floor).toFixed(2)} m above the floor · {(x - centre[0]).toFixed(1)} m across,{' '}
      {(y - centre[1]).toFixed(1)} m along · facing {facing.toFixed(0)}°
    </p>
  );
};

const Steps: FC<{ title: string; children: ReactNode }> = ({ title, children }) => (
  <div className="flex items-center gap-1.5">
    <span className="text-xs text-muted-foreground">{title}</span>
    <ButtonGroup>{children}</ButtonGroup>
  </div>
);

const StepButton: FC<{ help: string; disabled: boolean; onClick: () => void; children: ReactNode }> = ({
  help,
  disabled,
  onClick,
  children
}) => (
  <Button variant="outline" size="icon-sm" aria-label={help} title={help} disabled={disabled} onClick={onClick}>
    {children}
  </Button>
);

const Labelled: FC<{ label: string; help?: string; children: ReactNode }> = ({ label, help, children }) => (
  <div className="flex flex-col gap-1" title={help}>
    <span className="text-xs text-muted-foreground">{label}</span>
    {children}
  </div>
);
