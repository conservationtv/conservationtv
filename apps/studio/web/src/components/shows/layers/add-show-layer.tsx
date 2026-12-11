import { useState, type ComponentProps, type FC, type ReactNode } from 'react';
import { PlusIcon } from '@phosphor-icons/react';

import { Button } from '@conservationtv/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';

import { AddingLayerContext, useOpenAddLayerDialog } from '@/components/shows/layers/adding-layer';

// Adding a layer to a show: at the top, over its base and every other layer. `AddShowLayer` holds which add dialog is
// open; the page places the menu with an item for each kind of layer it offers, and each kind's dialog beside it, not
// inside the menu, which unmounts as it closes. Each composition's dialog is its own (./clock.tsx, ./web.tsx), and so
// is a stream's from elsewhere (./stream.tsx). Administrators add layers; the page decides who sees these.

export interface AddShowLayerProps {
  showId: string;
  children: ReactNode;
}

/** Where a show's add-layer menu and dialogs are placed. */
export const AddShowLayer: FC<AddShowLayerProps> = ({ showId, children }) => {
  const [open, setOpen] = useState<string | null>(null);
  return <AddingLayerContext value={{ showId, open, setOpen }}>{children}</AddingLayerContext>;
};

export interface AddShowLayerMenuProps {
  children: ReactNode;
}

/** The add-layer menu, of the items placed in it. */
export const AddShowLayerMenu: FC<AddShowLayerMenuProps> = ({ children }) => {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="sm" />}>
        <PlusIcon />
        Add layer
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export interface AddShowLayerItemProps extends ComponentProps<typeof DropdownMenuItem> {
  /** The dialog it opens, by the name that dialog is placed under. */
  dialog: string;
}

/** An item of the add-layer menu, opening a dialog. */
export const AddShowLayerItem: FC<AddShowLayerItemProps> = ({ dialog, onClick, ...props }) => {
  const openDialog = useOpenAddLayerDialog(dialog);
  return (
    <DropdownMenuItem
      onClick={event => {
        onClick?.(event);
        openDialog();
      }}
      {...props}
    />
  );
};
