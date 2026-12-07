import { useState, type ComponentProps, type FC, type ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import { useMutationState } from '@tanstack/react-query';
import { DotsThreeIcon, ImageBrokenIcon, PencilSimpleIcon, TrashIcon } from '@phosphor-icons/react';
import type { Camera } from '@conservationtv/studio-sdk';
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
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import { cameraPositionLineOf, presetThumbnailUrlOf } from '@/components/cameras/cameras';
import { FormError } from '@/components/common/form-error';
import { PresetNameSchema, type PresetNameInput } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { conflictAs } from '@/lib/conflict';
import { presetActionMutationKey, useDeletePreset, useRemovePresetPicture, useUpdatePreset } from '@/queries/cameras';

export type CameraPreset = Camera['presets'][number];

export const PRESET_NAME_TAKEN = 'This camera already has a preset called that.';

export const PresetGrid: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <ScrollArea className={className}>
      <div className="grid w-max auto-cols-[6.35rem] grid-flow-col grid-rows-2 content-start gap-2 p-2" {...props} />
    </ScrollArea>
  );
};

export interface PresetTileProps extends ComponentProps<'div'> {
  preset: CameraPreset;
}

export const PresetTile: FC<PresetTileProps> = ({ preset, className, children, ...props }) => {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            className={cn('group/preset relative aspect-3/2 overflow-hidden rounded-lg bg-muted', className)}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start gap-0">
        <span className="font-medium">{preset.name}</span>
        <span className="tabular-nums opacity-70">{cameraPositionLineOf(preset.position)}</span>
      </TooltipContent>
    </Tooltip>
  );
};

export interface PresetPictureProps {
  cameraId: string;
  preset: CameraPreset;
}

export const PresetPicture: FC<PresetPictureProps> = ({ cameraId, preset }) => {
  const organisationId = useOrganisationId();
  const url = presetThumbnailUrlOf(organisationId, cameraId, preset);
  if (url !== undefined) return <PresetImage key={url} url={url} name={preset.name} />;
  return <PresetPlaceholder>{preset.name}</PresetPlaceholder>;
};

interface PresetImageProps {
  url: string;
  name: string;
}

const PresetImage: FC<PresetImageProps> = ({ url, name }) => {
  const [failed, setFailed] = useState(false);
  if (failed) return <PresetPlaceholder>{name}</PresetPlaceholder>;
  return (
    <img
      src={url}
      // The studio API is another origin, and reads the picture by the session's cookie.
      crossOrigin="use-credentials"
      alt=""
      loading="lazy"
      draggable={false}
      className="size-full object-cover"
      onError={() => setFailed(true)}
    />
  );
};

const PresetPlaceholder: FC<ComponentProps<'span'>> = ({ children, ...props }) => {
  return (
    <span
      className="flex size-full items-center justify-center p-2 text-center text-custom-12 text-muted-foreground"
      {...props}
    >
      <span className="line-clamp-2">{children}</span>
    </span>
  );
};

export interface PresetNoticeProps extends ComponentProps<'p'> {
  cameraId: string;
}

export const PresetNotice: FC<PresetNoticeProps> = ({ cameraId, className, ...props }) => {
  const organisationId = useOrganisationId();
  const states = useMutationState({
    filters: { mutationKey: presetActionMutationKey(organisationId, cameraId) },
    select: mutation => mutation.state
  });
  const last = states.toSorted((earlier, later) => earlier.submittedAt - later.submittedAt).at(-1);
  if (last?.status !== 'error' || last.error === null) return null;
  return (
    <p role="status" className={cn('px-3 pb-3 text-custom-12 text-destructive', className)} {...props}>
      {last.error.message}
    </p>
  );
};

type PresetDialog = 'rename' | 'delete';

export interface PresetMenuProps {
  cameraId: string;
  preset: CameraPreset;
  children?: ReactNode;
}

export const PresetMenu: FC<PresetMenuProps> = ({ cameraId, preset, children }) => {
  const organisationId = useOrganisationId();
  const removePicture = useRemovePresetPicture(organisationId, cameraId);
  const [dialog, setDialog] = useState<PresetDialog | null>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="secondary"
              size="icon-xs"
              aria-label={`Manage ${preset.name}`}
              className="absolute top-1 right-1 opacity-0 shadow-sm group-hover/preset:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
            />
          }
        >
          <DotsThreeIcon weight="bold" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-44">
          {children}
          <DropdownMenuItem onClick={() => setDialog('rename')}>
            <PencilSimpleIcon />
            Rename
          </DropdownMenuItem>
          {preset.thumbnail !== null && (
            <DropdownMenuItem onClick={() => removePicture.mutate(preset.id)}>
              <ImageBrokenIcon />
              Remove thumbnail
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => setDialog('delete')}>
            <TrashIcon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenamePresetDialog
        cameraId={cameraId}
        preset={preset}
        open={dialog === 'rename'}
        onOpenChange={open => setDialog(open ? 'rename' : null)}
      />
      <DeletePresetDialog
        cameraId={cameraId}
        preset={preset}
        open={dialog === 'delete'}
        onOpenChange={open => setDialog(open ? 'delete' : null)}
      />
    </>
  );
};

export interface PresetDialogProps {
  cameraId: string;
  preset: CameraPreset;
  /** Opened and closed by whatever offers it: these dialogs have no trigger of their own. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Renames a preset. Chat commands name presets by what they are called, so one that named it finds it gone. */
export const RenamePresetDialog: FC<PresetDialogProps> = ({ cameraId, preset, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const update = useUpdatePreset(organisationId);
  const defaultValues: PresetNameInput = { name: preset.name };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: PresetNameSchema },
    onSubmit: ({ value }) =>
      update.mutate(
        { cameraId, presetId: preset.id, name: PresetNameSchema.parse(value).name },
        { onSuccess: () => onOpenChange(false) }
      )
  });
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (next) return;
        update.reset();
        form.reset();
      }}
    >
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="truncate">Rename {preset.name}</DialogTitle>
            <DialogDescription>
              Chat commands name a preset by what it is called: one that names this preset needs changing too.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            <FormError error={conflictAs(update.error, PRESET_NAME_TAKEN)} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={update.isPending}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export const DeletePresetDialog: FC<PresetDialogProps> = ({ cameraId, preset, open, onOpenChange }) => {
  const organisationId = useOrganisationId();
  const remove = useDeletePreset(organisationId);
  return (
    <AlertDialog
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (!next) remove.reset();
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="truncate">Delete {preset.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            A chat command that names this preset will find nothing to point the camera at.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() => remove.mutate({ cameraId, presetId: preset.id }, { onSuccess: () => onOpenChange(false) })}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
