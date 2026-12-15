import type { FC } from 'react';
import { useForm } from '@tanstack/react-form';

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

// A web page layer (packages/shows/src/web.show.tsx): a page over the whole canvas, such as an overlay from Pogly or
// StreamElements.

/** The dialog a web page is added from, under `dialog`. */
export const AddWebLayerDialog: FC<AddLayerDialogProps> = ({ dialog }) => {
  const defaultValues: ComposedLayerForm<'web'> = { name: '', params: { url: '' } };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: composedLayerValidator('web') },
    onSubmit: ({ value }) => addLayer(composedLayer('web', value))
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
            <DialogTitle>Add a web page</DialogTitle>
            <DialogDescription>
              A page over the whole canvas, such as an overlay from Pogly or StreamElements: it runs in every OBS
              sending the show out and on every member’s screen watching it, so add only a page you trust.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Web page" autoComplete="off" />}
            </form.Field>
            <form.Field name="params.url">
              {field => (
                <TextField field={field} label="Address" type="url" placeholder="https://" autoComplete="off" />
              )}
            </form.Field>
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
