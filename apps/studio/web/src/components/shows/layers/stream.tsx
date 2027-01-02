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
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import { useAddLayerDialog, type AddLayerDialogProps } from '@/components/shows/layers/adding-layer';
import { StreamLayerSchema, type StreamLayerInput } from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';

// A vignette stream composed elsewhere, as a layer: followed at its own address by the transport it
// is served by, with vignette's own sources alone, so
// it can show pages, text and pictures but none of the organisation's cameras.

interface TransportChoice {
  label: string;
  placeholder: string;
  description: string;
}

/** How a stream can be followed, as the dialog offers it: what each is called, its addresses, and what serves it. */
const TRANSPORTS = {
  websocket: {
    label: 'WebSocket',
    placeholder: 'wss://',
    description: 'Each change as it happens, from a server that holds a WebSocket open.'
  },
  sse: {
    label: 'Server-sent events',
    placeholder: 'https://',
    description: 'Each change as it happens, from an HTTP server. It must allow requests from other sites (CORS).'
  },
  poll: {
    label: 'Polling',
    placeholder: 'https://',
    description:
      'A file read again every 5 seconds, which needs no server: file storage will do. It must allow requests from other sites (CORS).'
  }
} satisfies Record<StreamLayerInput['transport'], TransportChoice>;

/** The dialog a stream from elsewhere is added from, under `dialog`. */
export const AddStreamLayerDialog: FC<AddLayerDialogProps> = ({ dialog }) => {
  const defaultValues: StreamLayerInput = { name: '', transport: 'websocket', url: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: StreamLayerSchema },
    onSubmit: ({ value }) => {
      const { name, ...stream } = StreamLayerSchema.parse(value);
      addLayer(name === undefined ? stream : { name, ...stream });
    }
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
            <DialogTitle>Add a vignette stream</DialogTitle>
            <DialogDescription>
              A vignette show composed elsewhere, followed at its own address. It can show pages, text and pictures, but
              none of your organisation’s cameras.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Vignette stream" autoComplete="off" />}
            </form.Field>
            <form.Field name="transport">
              {field => (
                <SelectField field={field} label="Followed by" description={TRANSPORTS[field.state.value].description}>
                  {Object.entries(TRANSPORTS).map(([transport, { label }]) => (
                    <NativeSelectOption key={transport} value={transport}>
                      {label}
                    </NativeSelectOption>
                  ))}
                </SelectField>
              )}
            </form.Field>
            <form.Subscribe selector={state => state.values.transport}>
              {transport => (
                <form.Field name="url">
                  {field => (
                    <TextField
                      field={field}
                      label="Stream address"
                      placeholder={TRANSPORTS[transport].placeholder}
                      autoComplete="off"
                    />
                  )}
                </form.Field>
              )}
            </form.Subscribe>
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
