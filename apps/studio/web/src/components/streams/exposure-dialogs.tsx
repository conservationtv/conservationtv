import type { FC } from 'react';
import { useForm, type AnyFieldApi } from '@tanstack/react-form';
import { PlusIcon } from '@phosphor-icons/react';
import type { Device, Network, Stream } from '@conservationtv/studio-sdk';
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
import { FieldDescription, FieldGroup } from '@conservationtv/ui/components/field';
import { NativeSelectOptGroup, NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import { PublisherOptions } from '@/components/streams/publisher-options';
import {
  gatewayGroups,
  upstreamChoices,
  type Delivery,
  type ListedGateway,
  type StreamExposure
} from '@/components/streams/stream-detail';
import { ExposureFeedSchema, ExposureSchema, type ExposureFeedInput, type ExposureInput } from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { conflictAs } from '@/lib/conflict';
import { holdsOne, type GatewayRecords } from '@/queries/plan';
import { useCreateExposure, useDeleteExposure, useUpdateExposure } from '@/queries/streams';

// Adding, changing and removing a stream's deliveries: its exposures, each to one gateway, fed by its source or by
// another of its exposures, carrying the picture its source gives. A delivery stays at the gateway it was made at: to
// go somewhere else, it is removed and another added. A gateway that holds one signal (the plan's `capacity`, as a
// hosted relay is) takes only what is published to it from outside, so it is offered to a stream with no source of its
// own, with nothing to choose about what feeds it or who sends it, and feeds nothing on. The API checks the chain (no loops,
// nothing removed from under what depends on it) and its refusals show in place.

/** What a delivery's form chooses from: the stream, the gateways it can go to, and the devices that can send it. */
export interface ExposureChoices {
  stream: Stream;
  gateways: ListedGateway[];
  networks: Network[];
  devices: Device[];
  /** The source device's name, for "fed by". */
  sourceName: string | undefined;
  /** Each gateway as the plan reads it (queries/plan.ts), by ID: what it takes, and whether it holds one signal. */
  records: GatewayRecords;
}

/**
 * The gateways a new delivery of the stream may go to: those published to at all, and one that holds one signal only
 * for a stream with no source of its own.
 */
function destinationsOf({ stream, gateways, records }: ExposureChoices): ListedGateway[] {
  const pushed = stream.sourceDeviceId === null;
  return gateways.filter(gateway => {
    const record = records.get(gateway.id);
    if (record === undefined || record.accepts.length === 0) return false;
    return record.capacity === 'many' || pushed;
  });
}

/** Why the API refuses a gateway that holds one signal (`in_use`), which it says only as a conflict. */
const GATEWAY_HELD =
  'That gateway already carries another stream, and carries one at a time: remove that stream’s delivery to it first.';

/**
 * The exposures one may be fed by: the stream's others that would not loop (`upstreamChoices`), except any at a
 * gateway that holds one signal, which is where a stream arrives and feeds nothing on.
 */
function feedersOf({ stream, records }: ExposureChoices, exposureId: string | undefined): StreamExposure[] {
  return upstreamChoices(stream, exposureId).filter(upstream => !holdsOne(records, upstream.gatewayId));
}

export interface AddExposureDialogProps {
  choices: ExposureChoices;
}

/** Delivers the stream to another gateway; the dialog closes once the exposure is made. */
export const AddExposureDialog: FC<AddExposureDialogProps> = ({ choices }) => {
  const organisationId = useOrganisationId();
  const create = useCreateExposure(organisationId);
  const defaultValues: ExposureInput = { gatewayId: '', upstreamExposureId: '', publisherDeviceId: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ExposureSchema },
    onSubmit: ({ value }) => {
      // Nothing feeds or is pinned to a gateway that holds one signal, whatever the form held before it was chosen.
      const single = holdsOne(choices.records, value.gatewayId);
      const chosen = single ? { ...value, upstreamExposureId: '', publisherDeviceId: '' } : value;
      dialog.mutate({ streamId: choices.stream.id, ...ExposureSchema.parse(chosen) });
    }
  });
  const dialog = useDialog(create, { onOpen: () => form.reset() });
  const gateways = destinationsOf(choices);
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="outline" />}>
        <PlusIcon />
        Add delivery
      </DialogTrigger>
      <DialogContent>
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a delivery</DialogTitle>
            <DialogDescription>
              Send {choices.stream.name} to a gateway, where it can be read: on one of your networks, or on the
              internet. It stays at the gateway you choose.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="gatewayId">
              {field => (
                <SelectField field={field} label="Gateway">
                  <NativeSelectOption value="" disabled>
                    Choose a gateway
                  </NativeSelectOption>
                  {gatewayGroups(gateways, choices.networks).map(group => (
                    <NativeSelectOptGroup key={group.label} label={group.label}>
                      {group.gateways.map(gateway => (
                        <NativeSelectOption key={gateway.id} value={gateway.id}>
                          {gateway.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelectOptGroup>
                  ))}
                </SelectField>
              )}
            </form.Field>
            <form.Subscribe selector={state => holdsOne(choices.records, state.values.gatewayId)}>
              {single =>
                single ? (
                  <FieldDescription>
                    It holds one stream, published to it from outside: what to connect with is on the stream’s Connect
                    tab once it is added.
                  </FieldDescription>
                ) : (
                  <>
                    <form.Field name="upstreamExposureId">
                      {field => <FedByField field={field} choices={choices} feeders={feedersOf(choices, undefined)} />}
                    </form.Field>
                    <form.Field name="publisherDeviceId">
                      {field => <PublishedByField field={field} devices={choices.devices} />}
                    </form.Field>
                  </>
                )
              }
            </form.Subscribe>
            <FormError error={conflictAs(create.error, GATEWAY_HELD)} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={create.isPending}>
              Add delivery
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export interface ExposureDialogProps {
  choices: ExposureChoices;
  delivery: Delivery;
}

/**
 * Changes what feeds a delivery and who sends it; the form starts from what is stored each time the dialog opens. It
 * stays at its gateway.
 */
export const EditExposureDialog: FC<ExposureDialogProps> = ({ choices, delivery }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateExposure(organisationId);
  const { exposure } = delivery;
  const defaultValues: ExposureFeedInput = {
    upstreamExposureId: exposure.upstreamExposureId ?? '',
    publisherDeviceId: exposure.publisherDeviceId ?? ''
  };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ExposureFeedSchema },
    onSubmit: ({ value }) =>
      dialog.mutate({ streamId: choices.stream.id, exposureId: exposure.id, ...ExposureFeedSchema.parse(value) })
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
            <DialogTitle>Edit the delivery to {delivery.name}</DialogTitle>
            <DialogDescription>
              It stays at {delivery.name}: to deliver somewhere else, remove it and add another.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="upstreamExposureId">
              {field => <FedByField field={field} choices={choices} feeders={feedersOf(choices, exposure.id)} />}
            </form.Field>
            <form.Field name="publisherDeviceId">
              {field => <PublishedByField field={field} devices={choices.devices} />}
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

/** Stops the delivery once confirmed. The API refuses while a delivery or a recorder depends on it, and says so here. */
export const DeleteExposureDialog: FC<ExposureDialogProps> = ({ choices, delivery }) => {
  const organisationId = useOrganisationId();
  const remove = useDeleteExposure(organisationId);
  const dialog = useDialog(remove);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Remove</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>Stop delivering to {delivery.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Readers there lose the stream. A delivery can’t be removed while another is fed from it or a recorder
            records it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() => dialog.mutate({ streamId: choices.stream.id, partId: delivery.exposure.id })}
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

interface FedByFieldProps {
  field: AnyFieldApi;
  choices: ExposureChoices;
  /** The exposures it may be fed by (`feedersOf`). */
  feeders: StreamExposure[];
}

/** What feeds a delivery: the stream's source, or another of its deliveries. */
const FedByField: FC<FedByFieldProps> = ({ field, choices, feeders }) => {
  return (
    <SelectField field={field} label="Takes the stream from">
      <NativeSelectOption value="">{choices.sourceName ?? 'Its publisher'} (the source)</NativeSelectOption>
      {feeders.map(feeder => (
        <NativeSelectOption key={feeder.id} value={feeder.id}>
          {gatewayName(choices.gateways, feeder.gatewayId)}
        </NativeSelectOption>
      ))}
    </SelectField>
  );
};

interface PublishedByFieldProps {
  field: AnyFieldApi;
  devices: Device[];
}

/** Who sends a delivery: the system's choice, or a device pinned to it. */
const PublishedByField: FC<PublishedByFieldProps> = ({ field, devices }) => {
  return (
    <SelectField
      field={field}
      label="Published by"
      description="Left to the system, a network’s active agent sends to its own MediaMTX gateway. Anywhere else needs a device pinned here."
    >
      <NativeSelectOption value="">Chosen by the system</NativeSelectOption>
      <PublisherOptions devices={devices} />
    </SelectField>
  );
};

function gatewayName(gateways: ListedGateway[], gatewayId: string): string {
  return gateways.find(gateway => gateway.id === gatewayId)?.name ?? 'Unknown gateway';
}
