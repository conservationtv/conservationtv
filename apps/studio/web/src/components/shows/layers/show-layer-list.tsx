import { createContext, use, useState, type ComponentProps, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { ArrowDownIcon, ArrowUpIcon, DotsSixVerticalIcon, DotsThreeIcon, TrashIcon } from '@phosphor-icons/react';
import { Reorder, useDragControls, type DragControls } from 'motion/react';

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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';

import { FormError } from '@/components/common/form-error';
import { layerView } from '@/components/shows/layers/views';
import { useOrganisationId } from '@/hooks/use-organisation';
import {
  showQueryOptions,
  useOrderShowLayers,
  useRemoveShowLayer,
  useSwitchShowLayer,
  type ShowLayer
} from '@/queries/shows';

// A show's layers (docs/shows.md): what is stacked over its base, each over those under it, listed top first as they
// are seen. Any member turns one on or off and puts them in order, by dragging a layer's handle or from its menu
// (which is how a keyboard moves one); administrators add and remove them. The list is the show's read: a drag is
// shown at once, and the order sent when it is let go.
//
// `ShowLayerList` lays the layers out and owns dragging them; the page writes each row from the parts here, which read
// their layer from the row they are in. What each layer looks like is its composition's (./views.ts).

/** The layers a drag is moving, top first, and the read it started from: a newer read is newer than the drag. */
interface Dragging {
  from: ShowLayer[];
  listed: ShowLayer[];
}

/** Which way a layer moves from its menu: up over the one above it, or down under the one below it. */
type Move = 'up' | 'down';

/** One row of the list, as its parts read it. */
interface ShowLayerRowState {
  showId: string;
  layer: ShowLayer;
  /** Whether it is over every other, or under every other: it can't move further. */
  top: boolean;
  bottom: boolean;
  controls: DragControls;
  drop: () => void;
  move: (way: Move) => void;
  removing: boolean;
  setRemoving: (removing: boolean) => void;
}

const ShowLayerRowContext = createContext<ShowLayerRowState | null>(null);

function useShowLayerRow(): ShowLayerRowState {
  const row = use(ShowLayerRowContext);
  if (row === null) throw new Error('A show layer’s parts are placed inside its <ShowLayerRow>');
  return row;
}

export interface ShowLayerListProps {
  showId: string;
  className?: string;
  /** A row for each layer, from the parts here. */
  children: (layer: ShowLayer) => ReactNode;
}

/** The show's layers, top first, each as `children` writes its row; and why an order sent from here was refused. */
export const ShowLayerList: FC<ShowLayerListProps> = ({ showId, className, children }) => {
  const organisationId = useOrganisationId();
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
    <>
      <Reorder.Group
        as="ul"
        axis="y"
        values={listed}
        onReorder={next => setDragging({ from: layers, listed: next })}
        className={cn('flex flex-col gap-1', className)}
      >
        {listed.map((layer, index) => (
          <RowScope
            key={layer.id}
            showId={showId}
            layer={layer}
            top={index === 0}
            bottom={index === listed.length - 1}
            drop={drop}
            move={way => move(layer.id, way)}
          >
            {children(layer)}
          </RowScope>
        ))}
      </Reorder.Group>
      <FormError error={order.error} />
    </>
  );
};

interface RowScopeProps extends Omit<ShowLayerRowState, 'controls' | 'removing' | 'setRemoving'> {
  children: ReactNode;
}

/** What one row's parts read: its layer, its place, its drag and whether it is being removed. */
const RowScope: FC<RowScopeProps> = ({ children, ...row }) => {
  const controls = useDragControls();
  const [removing, setRemoving] = useState(false);
  return <ShowLayerRowContext value={{ ...row, controls, removing, setRemoving }}>{children}</ShowLayerRowContext>;
};

export interface NoShowLayersProps {
  showId: string;
  children: ReactNode;
}

/** Its children while the show has no layers: its base is all there is. */
export const NoShowLayers: FC<NoShowLayersProps> = ({ showId, children }) => {
  const organisationId = useOrganisationId();
  const emptyQuery = useSuspenseQuery({
    ...showQueryOptions(organisationId, showId),
    select: show => show.layers.length === 0
  });
  return emptyQuery.data ? children : null;
};

export interface ShowLayerRowProps {
  className?: string;
  children: ReactNode;
}

/** A layer's row, dragged by its `ShowLayerHandle`. */
export const ShowLayerRow: FC<ShowLayerRowProps> = ({ className, children }) => {
  const { layer, controls, drop } = useShowLayerRow();
  return (
    <Reorder.Item
      value={layer}
      dragListener={false}
      dragControls={controls}
      onDragEnd={drop}
      whileDrag={{ scale: 1.02 }}
      className={cn(
        'flex list-none items-center gap-2 rounded-md border border-border bg-background py-1 pr-1 pl-0.5',
        className
      )}
    >
      {children}
    </Reorder.Item>
  );
};

/** Where a row is dragged from. */
export const ShowLayerHandle: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  const { controls } = useShowLayerRow();
  return (
    <span
      aria-hidden
      className={cn(
        'flex h-7 w-5 cursor-grab touch-none items-center justify-center text-muted-foreground active:cursor-grabbing',
        className
      )}
      onPointerDown={event => controls.start(event)}
      {...props}
    >
      <DotsSixVerticalIcon />
    </span>
  );
};

/** What the layer is, as its composition's icon. */
export const ShowLayerIcon: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  const { layer } = useShowLayerRow();
  const { Icon } = layerView(layer);
  return (
    <span className={cn('text-muted-foreground', className)} {...props}>
      <Icon />
    </span>
  );
};

/** The layer's name, and what it shows in a few words; faded while it is off. */
export const ShowLayerTitle: FC<ComponentProps<'span'>> = ({ className, ...props }) => {
  const { layer } = useShowLayerRow();
  const { detail } = layerView(layer);
  return (
    <span className={cn('flex min-w-0 flex-1 flex-col', !layer.enabled && 'opacity-60', className)} {...props}>
      <span className="truncate text-custom-13">{layer.name}</span>
      <span className="truncate text-custom-11 text-muted-foreground">{detail(layer)}</span>
    </span>
  );
};

/** Turns the layer on or off. Any member; shown at once. */
export const ShowLayerSwitch: FC = () => {
  const { showId, layer } = useShowLayerRow();
  const organisationId = useOrganisationId();
  const toggle = useSwitchShowLayer(organisationId, showId);
  return (
    <Switch
      aria-label={`Show ${layer.name}`}
      checked={layer.enabled}
      onCheckedChange={enabled => toggle.mutate({ layerId: layer.id, enabled })}
    />
  );
};

export interface ShowLayerMenuProps {
  children: ReactNode;
}

/** The layer's menu, of the items placed in it. */
export const ShowLayerMenu: FC<ShowLayerMenuProps> = ({ children }) => {
  const { layer } = useShowLayerRow();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`${layer.name} options`} />}>
        <DotsThreeIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/** Moves the layer one place up or down, from its menu: how a keyboard reorders the list. */
export const ShowLayerMoveItems: FC = () => {
  const { top, bottom, move } = useShowLayerRow();
  return (
    <>
      <DropdownMenuItem disabled={top} onClick={() => move('up')}>
        <ArrowUpIcon />
        Move up
      </DropdownMenuItem>
      <DropdownMenuItem disabled={bottom} onClick={() => move('down')}>
        <ArrowDownIcon />
        Move down
      </DropdownMenuItem>
    </>
  );
};

/** Asks to remove the layer, with the row's `ShowLayerRemoveDialog`. */
export const ShowLayerRemoveItem: FC = () => {
  const { setRemoving } = useShowLayerRow();
  return (
    <DropdownMenuItem variant="destructive" onClick={() => setRemoving(true)}>
      <TrashIcon />
      Remove
    </DropdownMenuItem>
  );
};

/** Confirms taking the layer out of the show: what it is goes with it. Administrators only, as the API decides. */
export const ShowLayerRemoveDialog: FC = () => {
  const { showId, layer, removing, setRemoving } = useShowLayerRow();
  const organisationId = useOrganisationId();
  const remove = useRemoveShowLayer(organisationId, showId);
  return (
    <AlertDialog open={removing} onOpenChange={setRemoving}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {layer.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            It goes off screen everywhere the show is, and what it is goes with it: add it again to bring it back.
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
