import type { FC } from 'react';
import { useForm } from '@tanstack/react-form';
import { DEFAULT_TIME_ZONE } from '@conservationtv/shows';

import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@conservationtv/ui/components/dialog';
import { FieldGroup } from '@conservationtv/ui/components/field';

import { FormError } from '@/components/common/form-error';
import {
  composedLayer,
  composedLayerValidator,
  useAddLayerDialog,
  type AddLayerDialogProps,
  type ComposedLayerForm
} from '@/components/shows/layers/adding-layer';
import { TextField } from '@/forms/text-field';

// A clock layer (packages/shows/src/clock.show.tsx): the time in a zone, in the top right corner.

/** Every time zone this browser knows, for the clock's zone to be picked from. */
const TIME_ZONES = Intl.supportedValuesOf('timeZone');

/** The dialog a clock is added from, under `dialog`: Central Time unless another zone is chosen. */
export const AddClockLayerDialog: FC<AddLayerDialogProps> = ({ dialog }) => {
  const defaultValues: ComposedLayerForm<'clock'> = { name: '', params: { timeZone: DEFAULT_TIME_ZONE } };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: composedLayerValidator('clock') },
    onSubmit: ({ value }) => addLayer(composedLayer('clock', value))
  });
  const { open, onOpenChange, add, addLayer } = useAddLayerDialog(dialog, () => form.reset());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            void form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a clock</DialogTitle>
            <DialogDescription>
              The time in a zone, in the top right corner, over the layers under it.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Clock" autoComplete="off" />}
            </form.Field>
            <form.Field name="params.timeZone">
              {field => <TextField field={field} label="Time zone" list="layer-time-zones" autoComplete="off" />}
            </form.Field>
            <datalist id="layer-time-zones">
              {TIME_ZONES.map(zone => (
                <option key={zone} value={zone} />
              ))}
            </datalist>
            <FormError error={add.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={add.isPending}>
              Add layer
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
