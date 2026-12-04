import type { FC, ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import { PlusIcon } from '@phosphor-icons/react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@conservationtv/ui/components/alert-dialog';
import { Button } from '@conservationtv/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@conservationtv/ui/components/dialog';
import { FieldGroup } from '@conservationtv/ui/components/field';
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import type { Delivery, StreamRecorder } from '@/components/streams/stream-detail';
import {
  RecorderDeliverySchema,
  RecorderSchema,
  type Recorder,
  type RecorderDeliveryInput,
  type RecorderInput
} from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useCreateRecorder, useDeleteRecorder, useUpdateRecorder } from '@/queries/streams';

// Adding, changing and removing a stream's recorders: each records one of its deliveries, the largest picture it
// carries, by the kind it was made as. Nothing acts on a recorder yet, which the page says where it lists them.

export interface AddRecorderDialogProps {
  streamId: string;
  /** The stream's deliveries, any of which can be recorded. */
  deliveries: Delivery[];
}

/** Records one of the stream's deliveries; the dialog closes once the recorder is made. */
export const AddRecorderDialog: FC<AddRecorderDialogProps> = ({ streamId, deliveries }) => {
  const organisationId = useOrganisationId();
  const create = useCreateRecorder(organisationId);
  const first = deliveries[0]?.exposure;
  const defaultValues: RecorderInput = {
    exposureId: first?.id ?? '',
    kind: ''
  };
  const dialog = useDialog(create);
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="outline" disabled={deliveries.length === 0} />}>
        <PlusIcon />
        Add recorder
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a recorder</DialogTitle>
          <DialogDescription>Choose a delivery to record: its largest picture is kept.</DialogDescription>
        </DialogHeader>
        <RecorderForm
          deliveries={deliveries}
          defaultValues={defaultValues}
          onSubmit={recorder => dialog.mutate({ streamId, ...recorder })}
        >
          <FormError error={create.error} />
          <DialogFooter>
            <Button type="submit" loading={create.isPending}>
              Add recorder
            </Button>
          </DialogFooter>
        </RecorderForm>
      </DialogContent>
    </Dialog>
  );
};

export interface RecorderDialogProps {
  streamId: string;
  recorder: StreamRecorder;
  deliveries: Delivery[];
}

/**
 * Changes which delivery a recorder records; the form starts from what is stored each time the dialog opens. Its kind
 * is what it was made as: for another, it is removed and one added.
 */
export const EditRecorderDialog: FC<RecorderDialogProps> = ({ streamId, recorder, deliveries }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateRecorder(organisationId);
  const defaultValues: RecorderDeliveryInput = { exposureId: recorder.exposureId };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: RecorderDeliverySchema },
    onSubmit: ({ value }) =>
      dialog.mutate({ streamId, recorderId: recorder.id, ...RecorderDeliverySchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Edit</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Edit the recorder</DialogTitle>
            <DialogDescription>
              It stays a {recorder.kind} recorder: for another kind, remove it and add one.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="exposureId">
              {field => (
                <SelectField field={field} label="Delivery">
                  <DeliveryOptions deliveries={deliveries} />
                </SelectField>
              )}
            </form.Field>
            <FormError error={update.error} />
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

export interface DeleteRecorderDialogProps {
  streamId: string;
  recorder: StreamRecorder;
}

/** Removes the recorder once confirmed. */
export const DeleteRecorderDialog: FC<DeleteRecorderDialogProps> = ({ streamId, recorder }) => {
  const organisationId = useOrganisationId();
  const remove = useDeleteRecorder(organisationId);
  const dialog = useDialog(remove);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Remove</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Remove this recorder?</AlertDialogTitle>
          <AlertDialogDescription>The delivery it records carries on as it is.</AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() => dialog.mutate({ streamId, partId: recorder.id })}
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

interface DeliveryOptionsProps {
  deliveries: Delivery[];
}

/** The stream's deliveries, as a select's options: what a recorder can record. */
const DeliveryOptions: FC<DeliveryOptionsProps> = ({ deliveries }) => {
  return deliveries.map(delivery => (
    <NativeSelectOption key={delivery.exposure.id} value={delivery.exposure.id}>
      {delivery.name}
    </NativeSelectOption>
  ));
};

interface RecorderFormProps {
  deliveries: Delivery[];
  defaultValues: RecorderInput;
  onSubmit: (recorder: Recorder) => void;
  /** What follows the fields: the dialog's error and footer. */
  children: ReactNode;
}

/** A new recorder's fields: the delivery it records, and the kind it is made as. */
const RecorderForm: FC<RecorderFormProps> = ({ deliveries, defaultValues, onSubmit, children }) => {
  const form = useForm({
    defaultValues,
    validators: { onSubmit: RecorderSchema },
    onSubmit: ({ value }) => onSubmit(RecorderSchema.parse(value))
  });
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        form.handleSubmit();
      }}
    >
      <FieldGroup className="py-4">
        <form.Field name="exposureId">
          {field => (
            <SelectField field={field} label="Delivery">
              <DeliveryOptions deliveries={deliveries} />
            </SelectField>
          )}
        </form.Field>
        <form.Field name="kind">
          {field => (
            <TextField
              field={field}
              label="Kind"
              description="The name of the recording implementation that should act on it."
              autoComplete="off"
            />
          )}
        </form.Field>
        {children}
      </FieldGroup>
    </form>
  );
};
