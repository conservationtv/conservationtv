import { Suspense, useDeferredValue, type FC } from 'react';
import { useForm, useStore, type AnyFieldApi } from '@tanstack/react-form';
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
import { FieldGroup } from '@conservationtv/ui/components/field';
import { NativeSelectOptGroup, NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import type { PlanNames } from '@/components/plan/words';
import { DeliveryProposalNote, DeliveryProposalSubmit } from '@/components/streams/delivery-proposal';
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
import type { DeliveryAsk, GatewayRecords } from '@/queries/plan';
import { useCreateExposure, useDeleteExposure, useUpdateExposure } from '@/queries/streams';

export interface ExposureChoices {
  stream: Stream;
  gateways: ListedGateway[];
  networks: Network[];
  devices: Device[];
  sourceName: string | undefined;
  records: GatewayRecords;
}

function namesOf({ stream, gateways, devices }: ExposureChoices): PlanNames {
  const byGateway = new Map(gateways.map(gateway => [gateway.id, gateway.name]));
  return new Map([
    ...devices.map(device => [device.id, device.name] as const),
    ...byGateway,
    ...stream.exposures.map(exposure => [exposure.id, byGateway.get(exposure.gatewayId) ?? 'Unknown gateway'] as const)
  ]);
}

interface ProposalProps {
  choices: ExposureChoices;
  ask: DeliveryAsk;
}

const Proposal: FC<ProposalProps> = ({ choices, ask }) => {
  if (ask.gatewayId === '') return null;
  return (
    <Suspense fallback={null}>
      <DeliveryProposalNote ask={ask} names={namesOf(choices)} />
    </Suspense>
  );
};

function useDeliveryAsk(
  streamId: string,
  exposureId: string | null,
  gatewayId: string,
  values: ExposureFeedInput
): DeliveryAsk {
  const chosenGatewayId = useDeferredValue(gatewayId);
  const upstreamExposureId = useDeferredValue(values.upstreamExposureId);
  const publisherDeviceId = useDeferredValue(values.publisherDeviceId);
  return {
    streamId,
    exposureId,
    gatewayId: chosenGatewayId,
    upstreamExposureId: upstreamExposureId || null,
    publisherDeviceId: publisherDeviceId || null
  };
}

interface SubmitProps {
  ask: DeliveryAsk;
  loading: boolean;
  label: string;
}

const Submit: FC<SubmitProps> = ({ ask, loading, label }) => {
  if (ask.gatewayId === '') {
    return (
      <Button type="submit" loading={loading}>
        {label}
      </Button>
    );
  }
  const waiting = (
    <Button type="submit" disabled>
      {label}
    </Button>
  );
  return (
    <Suspense fallback={waiting}>
      <DeliveryProposalSubmit ask={ask} loading={loading}>
        {label}
      </DeliveryProposalSubmit>
    </Suspense>
  );
};

export interface AddExposureDialogProps {
  choices: ExposureChoices;
}

export const AddExposureDialog: FC<AddExposureDialogProps> = ({ choices }) => {
  const organisationId = useOrganisationId();
  const create = useCreateExposure(organisationId);
  const defaultValues: ExposureInput = { gatewayId: '', upstreamExposureId: '', publisherDeviceId: '' };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ExposureSchema },
    onSubmit: ({ value }) => dialog.mutate({ streamId: choices.stream.id, ...ExposureSchema.parse(value) })
  });
  const dialog = useDialog(create, { onOpen: () => form.reset() });
  const values = useStore(form.store, state => state.values);
  const ask = useDeliveryAsk(choices.stream.id, null, values.gatewayId, values);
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
                  {gatewayGroups(choices.gateways, choices.networks).map(group => (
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
            <form.Field name="upstreamExposureId">
              {field => (
                <FedByField field={field} choices={choices} feeders={upstreamChoices(choices.stream, undefined)} />
              )}
            </form.Field>
            <form.Field name="publisherDeviceId">
              {field => <PublishedByField field={field} devices={choices.devices} />}
            </form.Field>
            <Proposal choices={choices} ask={ask} />
            <FormError error={create.error} />
          </FieldGroup>
          <DialogFooter>
            <Submit ask={ask} loading={create.isPending} label="Add delivery" />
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
  const values = useStore(form.store, state => state.values);
  const ask = useDeliveryAsk(choices.stream.id, exposure.id, exposure.gatewayId, values);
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
              {field => (
                <FedByField field={field} choices={choices} feeders={upstreamChoices(choices.stream, exposure.id)} />
              )}
            </form.Field>
            <form.Field name="publisherDeviceId">
              {field => <PublishedByField field={field} devices={choices.devices} />}
            </form.Field>
            {dialog.props.open && <Proposal choices={choices} ask={ask} />}
            <FormError error={update.error} />
          </FieldGroup>
          <DialogFooter>
            {dialog.props.open && <Submit ask={ask} loading={update.isPending} label="Save" />}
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
  feeders: StreamExposure[];
}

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

const PublishedByField: FC<PublishedByFieldProps> = ({ field, devices }) => {
  return (
    <SelectField
      field={field}
      label="Sent by"
      description="Left to the system, the plan chooses who sends it. Pin a device only to have that device send it."
    >
      <NativeSelectOption value="">Chosen by the system</NativeSelectOption>
      <PublisherOptions devices={devices} />
    </SelectField>
  );
};

function gatewayName(gateways: ListedGateway[], gatewayId: string): string {
  return gateways.find(gateway => gateway.id === gatewayId)?.name ?? 'Unknown gateway';
}
