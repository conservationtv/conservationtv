import { useState, type FC, type ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQuery } from '@tanstack/react-query';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BroadcastIcon,
  ClockIcon,
  DotsSixVerticalIcon,
  DotsThreeIcon,
  GlobeIcon,
  GridFourIcon,
  PlusIcon,
  TrashIcon
} from '@phosphor-icons/react';
import { Reorder, useDragControls } from 'motion/react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@conservationtv/ui/components/alert-dialog';
import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@conservationtv/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';
import { FieldGroup } from '@conservationtv/ui/components/field';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import {
  ClockLayerSchema,
  VignetteLayerSchema,
  WebLayerSchema,
  type ClockLayerInput,
  type VignetteLayerInput,
  type WebLayerInput
} from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useIsAdministrator, useOrganisationId } from '@/hooks/use-organisation';
import {
  showQueryOptions,
  useAddShowLayer,
  useOrderShowLayers,
  useRemoveShowLayer,
  useSwitchShowLayer,
  type ShowLayer
} from '@/queries/shows';

// A show's layers (docs/shows.md): what it puts on screen, each over those under it, listed top first as they are
// seen. Any member turns one on or off and puts them in order, by dragging a layer's handle or from its menu (which is
// how a keyboard moves one); administrators add and remove them. The list is the show's read: a drag is shown at
// once, and the order sent when it is let go.

/** The layers a drag is moving, top first, and the read it started from: a newer read is newer than the drag. */
interface Dragging {
  from: ShowLayer[];
  listed: ShowLayer[];
}

/** Which way a layer moves from its menu: up over the one above it, or down under the one below it. */
type Move = 'up' | 'down';

export interface ShowLayersProps {
  showId: string;
}

/** The show's layers, top first, each turned on or off and moved here; with the menu that adds one, for administrators. */
export const ShowLayers: FC<ShowLayersProps> = ({ showId }) => {
  const organisationId = useOrganisationId();
  const administrator = useIsAdministrator();
  const order = useOrderShowLayers(organisationId, showId);
  const layersQuery = useSuspenseQuery({ ...showQueryOptions(organisationId, showId), select: show => show.layers });
  const layers = layersQuery.data;
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const listed = dragging?.from === layers ? dragging.listed : [...layers].reverse();

  /** Send the order the drag left, bottom first, if it changed; the read shows it at once. */
  const drop = () => {
    if (dragging?.from !== layers) return setDragging(null);
    const layerIds = dragging.listed.map(layer => layer.id).reverse();
    if (layerIds.every((id, index) => layers[index]?.id === id)) return setDragging(null);
    order.mutate(layerIds, { onSettled: () => setDragging(null) });
  };

  /** Move a layer one place, from its menu. */
  const move = (layerId: string, way: Move) => {
    const layerIds = layers.map(layer => layer.id);
    const from = layerIds.indexOf(layerId);
    const to = way === 'up' ? from + 1 : from - 1;
    if (from === -1 || to < 0 || to >= layerIds.length) return;
    [layerIds[from], layerIds[to]] = [layerIds[to]!, layerIds[from]!];
    order.mutate(layerIds);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-custom-13 text-muted-foreground">Layers</span>
        {administrator && <AddLayerMenu showId={showId} hasGrid={layers.some(layer => layer.kind === 'grid')} />}
      </div>
      {listed.length === 0 ? (
        <p className="text-custom-12 text-muted-foreground">No layers: nothing is on screen.</p>
      ) : (
        <Reorder.Group
          as="ul"
          axis="y"
          values={listed}
          onReorder={next => setDragging({ from: layers, listed: next })}
          className="flex flex-col gap-1"
        >
          {listed.map((layer, index) => (
            <LayerRow
              key={layer.id}
              showId={showId}
              layer={layer}
              top={index === 0}
              bottom={index === listed.length - 1}
              onDrop={drop}
              onMove={way => move(layer.id, way)}
            />
          ))}
        </Reorder.Group>
      )}
      <FormError error={order.error} />
    </div>
  );
};

interface LayerRowProps {
  showId: string;
  layer: ShowLayer;
  /** Whether it is over every other, or under every other: it can't move further. */
  top: boolean;
  bottom: boolean;
  onDrop: () => void;
  onMove: (way: Move) => void;
}

/** One layer: dragged by its handle, turned on or off by its switch, and moved or removed from its menu. */
const LayerRow: FC<LayerRowProps> = ({ showId, layer, top, bottom, onDrop, onMove }) => {
  const organisationId = useOrganisationId();
  const administrator = useIsAdministrator();
  const toggle = useSwitchShowLayer(organisationId, showId);
  const controls = useDragControls();
  const [removing, setRemoving] = useState(false);
  return (
    <Reorder.Item
      value={layer}
      dragListener={false}
      dragControls={controls}
      onDragEnd={onDrop}
      whileDrag={{ scale: 1.02 }}
      className="flex list-none items-center gap-2 rounded-md border border-border bg-background py-1 pr-1 pl-0.5"
    >
      <span
        aria-hidden
        className="flex h-7 w-5 cursor-grab touch-none items-center justify-center text-muted-foreground active:cursor-grabbing"
        onPointerDown={event => controls.start(event)}
      >
        <DotsSixVerticalIcon />
      </span>
      <span className="text-muted-foreground">{kindIcon(layer)}</span>
      <span className={cn('flex min-w-0 flex-1 flex-col', !layer.enabled && 'opacity-60')}>
        <span className="truncate text-custom-13">{layer.name}</span>
        <span className="truncate text-custom-11 text-muted-foreground">{layerDetail(layer)}</span>
      </span>
      <Switch
        aria-label={`Show ${layer.name}`}
        checked={layer.enabled}
        onCheckedChange={enabled => toggle.mutate({ layerId: layer.id, enabled })}
      />
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`${layer.name} options`} />}>
          <DotsThreeIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem disabled={top} onClick={() => onMove('up')}>
            <ArrowUpIcon />
            Move up
          </DropdownMenuItem>
          <DropdownMenuItem disabled={bottom} onClick={() => onMove('down')}>
            <ArrowDownIcon />
            Move down
          </DropdownMenuItem>
          {administrator && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => setRemoving(true)}>
                <TrashIcon />
                Remove
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <RemoveLayerDialog showId={showId} layer={layer} open={removing} onOpenChange={setRemoving} />
    </Reorder.Item>
  );
};

/** What a layer is, as an icon. */
function kindIcon(layer: ShowLayer): ReactNode {
  if (layer.kind === 'grid') return <GridFourIcon />;
  if (layer.kind === 'clock') return <ClockIcon />;
  if (layer.kind === 'web') return <GlobeIcon />;
  return <BroadcastIcon />;
}

/** What a layer shows, in a few words: its kind, and its zone or where it comes from. */
function layerDetail(layer: ShowLayer): string {
  if (layer.kind === 'grid') return 'The lineup and takeover';
  if (layer.kind === 'clock') return `Clock · ${layer.timeZone ?? ''}`;
  const host = layer.url === null || !URL.canParse(layer.url) ? '' : new URL(layer.url).host;
  return `${layer.kind === 'web' ? 'Web page' : 'Vignette stream'} · ${host}`;
}

/** The dialog an add-layer item opens. */
type AddDialog = 'clock' | 'web' | 'vignette';

interface AddLayerMenuProps {
  showId: string;
  hasGrid: boolean;
}

/**
 * Adds a layer at the top of the show: the grid at once, where the show has none; a clock, a web page or a vignette
 * stream from a dialog asking what it needs. Administrators only.
 */
const AddLayerMenu: FC<AddLayerMenuProps> = ({ showId, hasGrid }) => {
  const organisationId = useOrganisationId();
  const add = useAddShowLayer(organisationId, showId);
  const [dialog, setDialog] = useState<AddDialog | null>(null);
  const opened = (kind: AddDialog) => (open: boolean) => setDialog(open ? kind : null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="sm" loading={add.isPending} />}>
          <PlusIcon />
          Add layer
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {!hasGrid && (
            <DropdownMenuItem onClick={() => add.mutate({ kind: 'grid' })}>
              <GridFourIcon />
              Grid
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => setDialog('clock')}>
            <ClockIcon />
            Clock…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setDialog('web')}>
            <GlobeIcon />
            Web page…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setDialog('vignette')}>
            <BroadcastIcon />
            Vignette stream…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <FormError error={dialog === null ? add.error : null} />
      <AddClockDialog showId={showId} open={dialog === 'clock'} onOpenChange={opened('clock')} />
      <AddWebDialog showId={showId} open={dialog === 'web'} onOpenChange={opened('web')} />
      <AddVignetteDialog showId={showId} open={dialog === 'vignette'} onOpenChange={opened('vignette')} />
    </>
  );
};

interface AddDialogProps {
  showId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Every time zone this browser knows, for the clock's zone to be picked from. */
const TIME_ZONES = Intl.supportedValuesOf('timeZone');

/** Adds a clock, reading a zone: Central Time unless another is chosen. */
const AddClockDialog: FC<AddDialogProps> = ({ showId, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const add = useAddShowLayer(organisationId, showId);
  const defaultValues: ClockLayerInput = { name: '', timeZone: 'America/Chicago' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ClockLayerSchema },
    onSubmit: ({ value }) =>
      add.mutate({ kind: 'clock', ...ClockLayerSchema.parse(value) }, { onSuccess: () => onOpenChange(false) })
  });
  return (
    <LayerDialog
      title="Add a clock"
      description="The time in a zone, in the top right corner, over the layers under it."
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        // It was opened from outside, so it is as it closes that it is made ready to open clean.
        if (next) return;
        add.reset();
        form.reset();
      }}
      onSubmit={() => form.handleSubmit()}
      pending={add.isPending}
      error={add.error}
    >
      <form.Field name="name">
        {field => <TextField field={field} label="Name" placeholder="Clock" autoComplete="off" />}
      </form.Field>
      <form.Field name="timeZone">
        {field => <TextField field={field} label="Time zone" list="layer-time-zones" autoComplete="off" />}
      </form.Field>
      <datalist id="layer-time-zones">
        {TIME_ZONES.map(zone => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </LayerDialog>
  );
};

/** Adds a web page over the whole canvas, such as an overlay from Pogly or StreamElements. */
const AddWebDialog: FC<AddDialogProps> = ({ showId, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const add = useAddShowLayer(organisationId, showId);
  const defaultValues: WebLayerInput = { name: '', url: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: WebLayerSchema },
    onSubmit: ({ value }) =>
      add.mutate({ kind: 'web', ...WebLayerSchema.parse(value) }, { onSuccess: () => onOpenChange(false) })
  });
  return (
    <LayerDialog
      title="Add a web page"
      description="A page over the whole canvas, such as an overlay from Pogly or StreamElements: it runs in every OBS sending the show out and on every member’s screen watching it, so add only a page you trust."
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (next) return;
        add.reset();
        form.reset();
      }}
      onSubmit={() => form.handleSubmit()}
      pending={add.isPending}
      error={add.error}
    >
      <form.Field name="name">
        {field => <TextField field={field} label="Name" placeholder="Web page" autoComplete="off" />}
      </form.Field>
      <form.Field name="url">
        {field => <TextField field={field} label="Address" type="url" placeholder="https://" autoComplete="off" />}
      </form.Field>
    </LayerDialog>
  );
};

/** Adds a vignette stream composed elsewhere, followed at its own address. */
const AddVignetteDialog: FC<AddDialogProps> = ({ showId, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const add = useAddShowLayer(organisationId, showId);
  const defaultValues: VignetteLayerInput = { name: '', url: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: VignetteLayerSchema },
    onSubmit: ({ value }) =>
      add.mutate({ kind: 'vignette', ...VignetteLayerSchema.parse(value) }, { onSuccess: () => onOpenChange(false) })
  });
  return (
    <LayerDialog
      title="Add a vignette stream"
      description="A vignette show composed elsewhere, followed at its WebSocket address. It can show pages, text and pictures, but none of your organisation’s cameras."
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (next) return;
        add.reset();
        form.reset();
      }}
      onSubmit={() => form.handleSubmit()}
      pending={add.isPending}
      error={add.error}
    >
      <form.Field name="name">
        {field => <TextField field={field} label="Name" placeholder="Vignette stream" autoComplete="off" />}
      </form.Field>
      <form.Field name="url">
        {field => <TextField field={field} label="Stream address" placeholder="wss://" autoComplete="off" />}
      </form.Field>
    </LayerDialog>
  );
};

interface LayerDialogProps {
  title: string;
  description: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: () => void;
  pending: boolean;
  error: Error | null;
  children: ReactNode;
}

/** The frame of an add-layer dialog: its form's fields, why it was refused, and the button that adds it. */
const LayerDialog: FC<LayerDialogProps> = ({
  title,
  description,
  open,
  onOpenChange,
  onSubmit,
  pending,
  error,
  children
}) => {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            {children}
            <FormError error={error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={pending}>
              Add layer
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

interface RemoveLayerDialogProps {
  showId: string;
  layer: ShowLayer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Confirms taking a layer out of the show: what it is goes with it. Administrators only. */
const RemoveLayerDialog: FC<RemoveLayerDialogProps> = ({ showId, layer, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const remove = useRemoveShowLayer(organisationId, showId);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {layer.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            It goes off screen everywhere the show is, and what it is goes with it: add it again to bring it back.
            {layer.kind === 'grid' && ' The lineup, layout and takeover stay as they are, for a grid added later.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => remove.mutate(layer.id)}>
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
