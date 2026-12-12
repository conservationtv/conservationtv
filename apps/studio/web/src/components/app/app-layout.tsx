import { Suspense, useEffect, useRef, useState, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { PushPinSimpleIcon, SignOutIcon, UserCircleGearIcon, XIcon } from '@phosphor-icons/react';
import { Reorder } from 'motion/react';
import { NavLink, Outlet } from 'react-router';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import { PinIcon } from '@/components/app/pins';
import { useSignOutOfStudio } from '@/hooks/use-sign-out-of-studio';
import type { Pin } from '@/lib/pins';
import { organisationListQueryOptions } from '@/queries/organisations';
import { pinListQueryOptions, useRemovePin, useReorderPins } from '@/queries/this-device';

/** How the rail opens out and the pane moves over with it: quick to start, settling gently. */
const slide = 'duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]';

/** The canvas light's crossfade as the rail opens and closes: slower than the rail, so the light settles after it. */
const fade = 'duration-750 ease-[cubic-bezier(0.22,1,0.36,1)]';

/**
 * A row on the rail: its icon in a square the width of the closed rail, so it stays put as the rail opens, and what
 * follows (a name) clipped by the rail's edge until there is room for it.
 */
const railRowClassName =
  'flex h-8 w-full shrink-0 items-center rounded-lg text-left text-sidebar-foreground hover:bg-interaction-hover focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-interaction-active';
const railIconClassName = 'flex size-8 shrink-0 items-center justify-center [&_svg]:size-4';
const railLabelClassName = cn(
  'min-w-0 flex-1 truncate pr-2 text-xs whitespace-nowrap opacity-0 transition-opacity group-data-open/rail:opacity-100',
  slide
);

/**
 * The app: a narrow rail down the left (the pages pinned on this browser, the account and signing out) beside the pane
 * every page under it renders in, framed on the canvas. The rail's pin opens it out to manage the pins (put them in
 * order, unpin them), sliding the pane over and dimming it until they're done. On a phone there's no room for the rail:
 * the pane fills the screen, and the layout inside it puts an AppBar over its page with what the rail holds. The canvas
 * is lit from behind the pane's top-left corner, through a fine grain (@conservationtv/ui/canvas.css).
 */
export const AppLayout: FC = () => {
  const [editingPins, setEditingPins] = useState(false);
  useEffect(() => {
    if (!editingPins) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setEditingPins(false);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [editingPins]);
  return (
    <div className="relative isolate flex h-dvh overflow-hidden bg-linear-to-b from-custom-canvas-top to-custom-canvas-bottom md:py-1.5 md:pr-1.5">
      <CanvasLight open={editingPins} />
      {/* The rail keeps its narrow place in the row; opened, it widens over the canvas while the pane moves over by
          as much (w-56 less w-12: translate-x-44), sliding rather than being laid out again narrower. */}
      <aside className="relative hidden w-12 shrink-0 md:block">
        <nav
          aria-label="Main navigation"
          data-open={editingPins || undefined}
          className={cn(
            'group/rail absolute inset-y-0 left-0 flex w-12 flex-col gap-3 overflow-x-hidden overflow-y-auto px-2 py-2 transition-[width] data-open:w-56',
            slide
          )}
        >
          {/* The pins are this browser's own, read from storage: there at once, with nothing to wait for. */}
          <Suspense>
            <RailPins editing={editingPins} onEditingChange={setEditingPins} />
          </Suspense>
          <div className="mt-auto flex flex-col gap-0.5">
            <RailTooltip label="Your account" disabled={editingPins}>
              <TooltipTrigger
                render={<NavLink to="/account" className={railRowClassName} onClick={() => setEditingPins(false)} />}
              >
                <span className={railIconClassName}>
                  <UserCircleGearIcon aria-hidden="true" />
                </span>
                <span className={railLabelClassName}>Your account</span>
              </TooltipTrigger>
            </RailTooltip>
            <SignOutButton tooltip={!editingPins} />
          </div>
        </nav>
      </aside>

      <main
        className={cn(
          'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background transition-transform md:rounded-lg md:border md:border-border md:shadow-[0_0_12px_0_var(--custom-surface-shadow)]',
          slide,
          editingPins && 'md:translate-x-44'
        )}
      >
        {/* Out of reach while the pins are being edited: a press on the dimmed pane puts the rail away instead. */}
        <div className="contents" inert={editingPins}>
          {/* Route pages fill this pane and own their scrolling regions. The rail stays while they load. */}
          <Suspense fallback={<Spinner className="m-auto size-6 text-muted-foreground" />}>
            <Outlet />
          </Suspense>
        </div>
        <div
          aria-hidden
          className={cn(
            'absolute inset-0 z-50 bg-background/70 transition-opacity',
            slide,
            editingPins ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
          onClick={() => setEditingPins(false)}
        />
      </main>
    </div>
  );
};

interface CanvasLightProps {
  /** Whether the rail is open to edit the pins, which the light sweeps down to meet. */
  open: boolean;
}

/**
 * The canvas's light and the grain it falls on, behind the rail and the pane (@conservationtv/ui/canvas.css). At the
 * top, the light's heart at the pane's corner, fading to a softer, wider glow over the rail while it is open, and back
 * as it closes. Not on a phone, where the pane covers the canvas.
 */
const CanvasLight: FC<CanvasLightProps> = ({ open }) => {
  return (
    <div
      aria-hidden
      data-open={open || undefined}
      className="group/canvas pointer-events-none absolute inset-0 -z-10 hidden overflow-hidden md:block"
    >
      <div className="canvas-light" />
      <div className={cn('canvas-light-corner transition-opacity group-data-open/canvas:opacity-0', fade)} />
      <div className={cn('canvas-light-open opacity-0 transition-opacity group-data-open/canvas:opacity-100', fade)} />
      <div className="canvas-grain absolute inset-0" />
    </div>
  );
};

interface RailTooltipProps {
  /** What the row is, beside it while the rail is narrow. */
  label: string;
  /** While the rail is open, its rows say what they are themselves. */
  disabled: boolean;
  /** The TooltipTrigger. */
  children: ReactNode;
}

const RailTooltip: FC<RailTooltipProps> = ({ label, disabled, children }) => {
  return (
    <Tooltip disabled={disabled}>
      {children}
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
};

interface RailPinsProps {
  /** Whether the rail is open to manage the pins. */
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}

/**
 * The pages pinned on this browser, under a pin that opens the rail out to manage them; nothing at all while there are
 * none, unless the last was just unpinned there. Closed, each opens its page. Open, each is named, with the
 * organisation it is in, and can be dragged into place or unpinned.
 */
const RailPins: FC<RailPinsProps> = ({ editing, onEditingChange }) => {
  const pinsQuery = useSuspenseQuery(pinListQueryOptions());
  const reorder = useReorderPins();
  const openButton = useRef<HTMLButtonElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const opened = useRef(editing);
  // The button pressed goes as the rail opens or closes: focus moves to the one that takes its place, for a keyboard
  // to stay in the rail. Not on first showing, when nothing has been pressed. Without scrolling to it: the cross is
  // past the narrow rail's edge until it has opened, and the rail, though it hides what runs over, would be scrolled
  // sideways to show it, taking the pin off its left edge for as long as it took to widen.
  useEffect(() => {
    if (opened.current === editing) return;
    opened.current = editing;
    const next = editing ? doneButton.current : openButton.current;
    next?.focus({ preventScroll: true });
  }, [editing]);
  if (pinsQuery.data.length === 0 && !editing) return null;
  return (
    <div className="flex flex-col gap-0.5">
      {/* Closed, the pin alone opens the rail out; open, the row is a heading, closed again by its cross (or a press
          on the dimmed pane). */}
      <div className="flex h-7 w-full shrink-0 items-center text-muted-foreground">
        {editing ? (
          <span className={railIconClassName}>
            <PushPinSimpleIcon weight="fill" className="size-3! text-custom-icon-pin" aria-hidden="true" />
          </span>
        ) : (
          <RailTooltip label="Edit your pins" disabled={false}>
            <TooltipTrigger
              render={
                <button
                  ref={openButton}
                  type="button"
                  aria-label="Edit your pins"
                  aria-expanded={false}
                  className={cn(railIconClassName, railRowClassName, 'h-7 w-8')}
                  onClick={() => onEditingChange(true)}
                />
              }
            >
              <PushPinSimpleIcon weight="fill" className="size-3! text-custom-icon-pin" aria-hidden="true" />
            </TooltipTrigger>
          </RailTooltip>
        )}
        <span className={railLabelClassName}>Edit your pins</span>
        <button
          ref={doneButton}
          type="button"
          aria-label="Done editing your pins"
          inert={!editing}
          className={cn(
            'mr-1 flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 transition-opacity group-data-open/rail:opacity-100 hover:bg-interaction-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring',
            slide
          )}
          onClick={() => onEditingChange(false)}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {pinsQuery.data.length === 0 ? (
        <p className={cn(railLabelClassName, 'px-2 py-1.5 text-muted-foreground')}>
          Nothing pinned. Pin a stream, show or camera from its page.
        </p>
      ) : (
        <Reorder.Group
          as="ul"
          axis="y"
          values={pinsQuery.data}
          onReorder={pins => reorder.mutate(pins)}
          className="flex flex-col gap-0.5"
        >
          {pinsQuery.data.map(pin => (
            <RailPin key={pin.to} pin={pin} editing={editing} onNavigate={() => onEditingChange(false)} />
          ))}
        </Reorder.Group>
      )}
    </div>
  );
};

interface RailPinProps {
  pin: Pin;
  editing: boolean;
  onNavigate: () => void;
}

/** One pin: a link to its page on the narrow rail; on the open rail, a row to drag into place, with a way to unpin it. */
const RailPin: FC<RailPinProps> = ({ pin, editing, onNavigate }) => {
  const remove = useRemovePin();
  const content = (
    <>
      <span className={railIconClassName}>
        <PinIcon kind={pin.kind} />
      </span>
      <span className={cn(railLabelClassName, 'flex flex-col pr-0 leading-tight')}>
        <span className="truncate">{pin.label}</span>
        <Suspense fallback={null}>
          <PinOrganisation to={pin.to} />
        </Suspense>
      </span>
    </>
  );
  return (
    <Reorder.Item
      value={pin}
      dragListener={editing}
      className={cn('relative list-none', editing && 'cursor-grab active:cursor-grabbing')}
      whileDrag={{ scale: 1.02 }}
    >
      {editing ? (
        <div className={cn(railRowClassName, 'h-9')}>
          {content}
          <button
            type="button"
            aria-label={`Unpin ${pin.label}`}
            className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-interaction-active hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onPointerDown={event => event.stopPropagation()}
            onClick={() => remove.mutate(pin.to)}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <RailTooltip label={pin.label} disabled={false}>
          <TooltipTrigger
            render={
              <NavLink to={pin.to} draggable={false} className={cn(railRowClassName, 'h-9')} onClick={onNavigate} />
            }
          >
            {content}
          </TooltipTrigger>
        </RailTooltip>
      )}
    </Reorder.Item>
  );
};

/** Under a pin's name, the organisation its page is in, from the account's organisations; nothing for a page outside one. */
interface PinOrganisationProps {
  /** The pinned page's path. */
  to: string;
}

const PinOrganisation: FC<PinOrganisationProps> = ({ to }) => {
  const organisationId = /^\/organisations\/([^/]+)/u.exec(to)?.[1];
  if (organisationId === undefined) return null;
  return <PinOrganisationName organisationId={organisationId} />;
};

interface PinOrganisationNameProps {
  organisationId: string;
}

const PinOrganisationName: FC<PinOrganisationNameProps> = ({ organisationId }) => {
  const organisationsQuery = useSuspenseQuery(organisationListQueryOptions());
  const organisation = organisationsQuery.data.find(listed => listed.id === organisationId);
  if (organisation === undefined) return null;
  return <span className="truncate text-[0.6875rem] text-muted-foreground">{organisation.name}</span>;
};

interface SignOutButtonProps {
  /** Named beside it while the rail is narrow. */
  tooltip: boolean;
}

/** Signs out, then leaves for the sign-in page: everything under the app needs a session. */
const SignOutButton: FC<SignOutButtonProps> = ({ tooltip }) => {
  const signOut = useSignOutOfStudio();
  return (
    <RailTooltip label="Sign out" disabled={!tooltip}>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(railRowClassName, signOut.pending && 'opacity-50')}
            disabled={signOut.pending}
            onClick={signOut.signOut}
          />
        }
      >
        <span className={railIconClassName}>
          <SignOutIcon aria-hidden="true" />
        </span>
        <span className={railLabelClassName}>Sign out</span>
      </TooltipTrigger>
    </RailTooltip>
  );
};
