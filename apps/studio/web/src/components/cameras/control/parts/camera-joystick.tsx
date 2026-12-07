import { Suspense, useState, type FC, type PointerEvent } from 'react';
import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  GameControllerIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon
} from '@phosphor-icons/react';
import type { CameraCapabilities } from '@conservationtv/cameras';
import { Button, type ButtonProps } from '@conservationtv/ui/components/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import { useCameraCapabilities } from '@/components/cameras/control/camera-capabilities';
import { useCameraControl, useCameraLock } from '@/components/cameras/control/camera-control-context';
import {
  useGamepad,
  useSteer,
  useSteering,
  useZoomDrag
} from '@/components/cameras/control/drive/camera-drive-context';
import { eased, NUDGE_SPEED, STILL, uneased, type Steering } from '@/components/cameras/control/drive/camera-steering';
import { useCamera, zoomOf } from '@/components/cameras/control/store/camera-store';
import { StatusDot } from '@/components/common/status';

const KNOB_PX = 20;
const HOLD_SPEED = 0.5;

const GLOW_FROM = 0.4;

interface Deflection {
  x: number;
  y: number;
}

function deflectionOf(event: PointerEvent<HTMLElement>, pans: boolean, tilts: boolean): Deflection {
  const bounds = event.currentTarget.getBoundingClientRect();
  const reach = bounds.width / 2 - KNOB_PX / 2;
  const x = pans ? (event.clientX - (bounds.left + bounds.width / 2)) / reach : 0;
  const y = tilts ? (event.clientY - (bounds.top + bounds.height / 2)) / reach : 0;
  const scale = Math.min(1, 1 / Math.max(Math.hypot(x, y), Number.EPSILON));
  return { x: x * scale, y: y * scale };
}

function zoomAt(event: PointerEvent<HTMLElement>): number {
  const bounds = event.currentTarget.getBoundingClientRect();
  const along = (event.clientY - bounds.top - KNOB_PX / 2) / (bounds.height - KNOB_PX);
  return 1 - Math.min(1, Math.max(0, along));
}

export interface CameraHoldButtonProps extends ButtonProps {
  steering: Steering;
}

export const CameraHoldButton: FC<CameraHoldButtonProps> = ({ steering, ...props }) => {
  const steer = useSteer('hold');
  const release = () => steer(STILL);
  return (
    <Button
      onPointerDown={event => {
        if (event.button === 0) steer(steering);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onPointerLeave={release}
      onBlur={release}
      // A long press on a touch screen is a hold, not a request for the menu.
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (!event.repeat && (event.key === ' ' || event.key === 'Enter')) steer(steering);
      }}
      onKeyUp={release}
      {...props}
    />
  );
};

/**
 * The controls that drive the camera by hand, for the axes it has. Nothing outside a control session, or for a
 * camera that can't be driven: a page sets it down either way.
 */
export const CameraJoystick: FC = () => {
  const control = useCameraControl();
  if (!control) return null;
  return (
    <Suspense
      fallback={
        <div aria-hidden="true" className="h-40 w-48 shrink-0 border-b border-border sm:border-r sm:border-b-0" />
      }
    >
      <CapableJoystick />
    </Suspense>
  );
};

const CapableJoystick: FC = () => {
  const capabilities = useCameraCapabilities();
  const locked = useCameraLock() !== null;
  if (capabilities === null || !capabilities.moves.includes('continuous')) return null;
  return (
    <div
      inert={locked}
      className={cn(
        'flex shrink-0 items-stretch justify-center gap-2.5 border-b border-border p-2 transition-opacity select-none sm:border-r sm:border-b-0',
        locked && 'opacity-40'
      )}
    >
      {capabilities.zoom && <CameraZoomSlider absolute={capabilities.moves.includes('absolute')} />}
      <CameraPadArea capabilities={capabilities} />
    </div>
  );
};

interface CameraZoomSliderProps {
  absolute: boolean;
}

const CameraZoomSlider: FC<CameraZoomSliderProps> = ({ absolute }) => {
  const zoom = useCamera(zoomOf);
  const { dragged, drag, release } = useZoomDrag();
  const follow = (event: PointerEvent<HTMLDivElement>) => {
    const target = zoomAt(event);
    drag(target);
  };
  const shown = dragged ?? zoom;
  return (
    <div className="flex flex-col items-center gap-1">
      <CameraHoldButton
        variant="ghost"
        size="icon-xs"
        aria-label="Zoom in while held"
        steering={{ ...STILL, zoom: HOLD_SPEED }}
      >
        <MagnifyingGlassPlusIcon />
      </CameraHoldButton>
      <div
        role="slider"
        aria-label="Zoom"
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={shown === undefined ? undefined : Math.round(shown * 100)}
        aria-disabled={!absolute}
        tabIndex={-1}
        className={cn(
          'relative min-h-[4.4rem] w-5 flex-1 touch-none',
          !absolute && 'pointer-events-none',
          dragged === null ? 'cursor-grab' : 'cursor-grabbing'
        )}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          follow(event);
        }}
        onPointerMove={event => {
          if (dragged !== null) follow(event);
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onContextMenu={event => event.preventDefault()}
      >
        <span className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 rounded-full bg-muted" />
        {shown !== undefined && (
          <span
            className={cn(
              'pointer-events-none absolute left-1/2 -ml-[10px] size-[20px] rounded-full bg-foreground/65 shadow-md',
              dragged === null && 'transition-[top] duration-300 ease-linear'
            )}
            style={{ top: `calc(${1 - shown} * (100% - ${KNOB_PX}px))` }}
          />
        )}
      </div>
      <CameraHoldButton
        variant="ghost"
        size="icon-xs"
        aria-label="Zoom out while held"
        steering={{ ...STILL, zoom: -HOLD_SPEED }}
      >
        <MagnifyingGlassMinusIcon />
      </CameraHoldButton>
    </div>
  );
};

interface CameraPadAreaProps {
  capabilities: CameraCapabilities;
}

const CameraPadArea: FC<CameraPadAreaProps> = ({ capabilities }) => {
  const pans = capabilities.pan !== undefined;
  const tilts = capabilities.tilt !== undefined;
  return (
    <div className="relative grid grid-cols-[1rem_auto_1rem] grid-rows-[1rem_auto_1rem] place-items-center gap-0.5">
      {tilts && (
        <CameraNudgeButton className="col-start-2 row-start-1" label="up" steering={{ ...STILL, tilt: NUDGE_SPEED }}>
          <CaretUpIcon weight="fill" />
        </CameraNudgeButton>
      )}
      {pans && (
        <CameraNudgeButton className="col-start-1 row-start-2" label="left" steering={{ ...STILL, pan: -NUDGE_SPEED }}>
          <CaretLeftIcon weight="fill" />
        </CameraNudgeButton>
      )}
      {(pans || tilts) && <CameraPad pans={pans} tilts={tilts} />}
      {pans && (
        <CameraNudgeButton className="col-start-3 row-start-2" label="right" steering={{ ...STILL, pan: NUDGE_SPEED }}>
          <CaretRightIcon weight="fill" />
        </CameraNudgeButton>
      )}
      {tilts && (
        <CameraNudgeButton className="col-start-2 row-start-3" label="down" steering={{ ...STILL, tilt: -NUDGE_SPEED }}>
          <CaretDownIcon weight="fill" />
        </CameraNudgeButton>
      )}
      <CameraGamepadSwitch className="absolute -top-0.5 -right-1" />
    </div>
  );
};

interface CameraNudgeButtonProps extends CameraHoldButtonProps {
  label: string;
}

const CameraNudgeButton: FC<CameraNudgeButtonProps> = ({ label, className, ...props }) => {
  return (
    <CameraHoldButton
      variant="ghost"
      size="icon-xs"
      aria-label={`Move ${label} while held`}
      className={cn('size-4 text-custom-text-secondary [&_svg:not([class*=size-])]:size-2.5', className)}
      {...props}
    />
  );
};

interface CameraPadProps {
  pans: boolean;
  tilts: boolean;
}

const CameraPad: FC<CameraPadProps> = ({ pans, tilts }) => {
  const steer = useSteer('pad');
  const steering = useSteering();
  const [held, setHeld] = useState(false);
  const [towards, setTowards] = useState<Deflection>({ x: 0, y: 0 });
  const follow = (event: PointerEvent<HTMLDivElement>) => {
    const pull = deflectionOf(event, pans, tilts);
    steer({ ...STILL, pan: eased(pull.x), tilt: eased(-pull.y) });
  };
  const release = () => {
    setHeld(false);
    steer(STILL);
  };
  const knob: Deflection = { x: uneased(steering.pan), y: -uneased(steering.tilt) };
  const reached = Math.min(1, Math.hypot(knob.x, knob.y));
  if (reached > 0 && (knob.x / reached !== towards.x || knob.y / reached !== towards.y)) {
    setTowards({ x: knob.x / reached, y: knob.y / reached });
  }
  return (
    <div
      role="application"
      aria-label="Joystick: drag from the middle to steer the camera, further for faster"
      className={cn(
        'relative col-start-2 row-start-2 size-[6.6rem] touch-none rounded-full border [container-type:inline-size] border-border bg-radial from-muted to-background',
        held ? 'cursor-grabbing' : 'cursor-grab'
      )}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setHeld(true);
        follow(event);
      }}
      onPointerMove={event => {
        if (held) follow(event);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onContextMenu={event => event.preventDefault()}
    >
      <CameraPadGlow towards={towards} reached={reached} />
      <span
        className={cn(
          'pointer-events-none absolute top-1/2 left-1/2 -mt-[10px] -ml-[10px] size-[20px] rounded-full bg-foreground/65 shadow-md',
          !held && 'transition-transform duration-100 ease-out'
        )}
        style={{
          transform: `translate(calc(${knob.x} * (50cqw - ${KNOB_PX / 2}px)), calc(${knob.y} * (50cqw - ${KNOB_PX / 2}px)))`
        }}
      />
    </div>
  );
};

interface CameraPadGlowProps {
  towards: Deflection;
  reached: number;
}

const CameraPadGlow: FC<CameraPadGlowProps> = ({ towards, reached }) => {
  const strength = Math.max(0, (reached - GLOW_FROM) / (1 - GLOW_FROM));
  return (
    <span className="pointer-events-none absolute inset-0 overflow-hidden rounded-full">
      <span
        className="absolute -mt-[40%] -ml-[40%] size-[80%] rounded-full bg-radial from-[hsl(15.5_44.7%_75.5%/0.6)] to-transparent to-70% transition-opacity duration-200 ease-out"
        style={{ left: `${50 + towards.x * 50}%`, top: `${50 + towards.y * 50}%`, opacity: strength }}
      />
    </span>
  );
};

function gamepadNoteOf(connected: boolean, enabled: boolean): string {
  if (!enabled) return 'Gamepad off: it does nothing until it is switched back on.';
  if (!connected) return 'No gamepad connected. Press a button on one for the browser to see it.';
  return 'Gamepad on: the left stick steers, the triggers zoom. Press to switch it off.';
}

interface CameraGamepadSwitchProps {
  className?: string;
}

const CameraGamepadSwitch: FC<CameraGamepadSwitchProps> = ({ className }) => {
  const { connected, enabled, setEnabled } = useGamepad();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={enabled}
            aria-label={enabled ? 'Switch the gamepad off' : 'Switch the gamepad on'}
            className={cn('h-5 gap-1 px-1', !(connected && enabled) && 'text-muted-foreground', className)}
            onClick={() => setEnabled(!enabled)}
          />
        }
      >
        <GameControllerIcon className="size-3.5" />
        <StatusDot status="ok" className={cn('shrink-0', !(connected && enabled) && 'invisible')} />
      </TooltipTrigger>
      <TooltipContent>{gamepadNoteOf(connected, enabled)}</TooltipContent>
    </Tooltip>
  );
};
