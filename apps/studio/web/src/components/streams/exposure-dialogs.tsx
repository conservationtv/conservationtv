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
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@conservationtv/ui/components/field';
import { NativeSelectOptGroup, NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { ToggleGroup, ToggleGroupItem } from '@conservationtv/ui/components/toggle-group';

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
import {
  EXPOSURE_SIZES,
  ExposureFeedSchema,
  ExposureSchema,
  type ExposureFeedInput,
  type ExposureInput
} from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import { takesSizes, type DeliveryAsk, type GatewayRecords } from '@/queries/plan';
import { useCreateExposure, useDeleteExposure, useUpdateExposure } from '@/queries/streams';

// Adding, changing and removing a stream's deliveries: its exposures, each to one gateway, taking the stream from its
// source or from another of its exposures. A delivery stays at the gateway it was made at: to go somewhere else, it is
// removed and another added. Nothing here says what a gateway takes or what may be sent on from it: the form asks the
// plan how the delivery chosen would run (delivery-proposal.tsx), shows what it says, and cannot be sent while the
// plan says the write would be refused, which the API then decides by the same rules. The one thing left to the write
// alone is a chain that loops, which is not offered (`upstreamChoices`). A delivery at a gateway published to by MoQ
// may carry smaller sizes beside its source's picture, chosen here: no other offers them (`takesSizes`).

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

/** What the plan's IDs in a proposal are called: devices, gateways, and the stream's deliveries by their gateways. */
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

/** What the plan says of the delivery the form holds, once it has a gateway. */
const Proposal: FC<ProposalProps> = ({ choices, ask }) => {
  if (ask.gatewayId === '') return null;
  return (
    <Suspense fallback={null}>
      <DeliveryProposalNote ask={ask} names={namesOf(choices)} />
    </Suspense>
  );
};

/**
 * The delivery a form holds, as the plan is asked about it. Each value is deferred on its own, so the plan is asked
 * again as the form changes while what it said last stays shown until the next answer arrives.
 */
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

/** The form's button, which waits on the plan once the form has a gateway to ask it about. */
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

/** Delivers the stream to another gateway; the dialog closes once the exposure is made. */
export const AddExposureDialog: FC<AddExposureDialogProps> = ({ choices }) => {
  const organisationId = useOrganisationId();
  const create = useCreateExposure(organisationId);
  const defaultValues: ExposureInput = { gatewayId: '', upstreamExposureId: '', publisherDeviceId: '', sizes: [] };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ExposureSchema },
    onSubmit: ({ value }) => {
      const exposure = ExposureSchema.parse(value);
      // Sizes chosen for a gateway, then another chosen that carries none, are not sent.
      const sizes = takesSizes(choices.records, exposure.gatewayId) ? exposure.sizes : [];
      return dialog.mutate({ streamId: choices.stream.id, ...exposure, sizes });
    }
  });
  const dialog = useDialog(create, { onOpen: () => form.reset() });
  const values = useStore(form.store, state => state.values);
  // The plan is asked again as the form changes; what it said last stays shown until the next answer arrives.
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
            {takesSizes(choices.records, values.gatewayId) && (
              <form.Field name="sizes">{field => <SizesField field={field} />}</form.Field>
            )}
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
 * Changes what feeds a delivery, who sends it and the sizes it carries; the form starts from what is stored each time
 * the dialog opens. It stays at its gateway.
 */
export const EditExposureDialog: FC<ExposureDialogProps> = ({ choices, delivery }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateExposure(organisationId);
  const { exposure } = delivery;
  const defaultValues: ExposureFeedInput = {
    upstreamExposureId: exposure.upstreamExposureId ?? '',
    publisherDeviceId: exposure.publisherDeviceId ?? '',
    sizes: EXPOSURE_SIZES.filter(size => exposure.sizes.some(chosen => String(chosen) === size))
  };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: ExposureFeedSchema },
    onSubmit: ({ value }) =>
      dialog.mutate({ streamId: choices.stream.id, exposureId: exposure.id, ...ExposureFeedSchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  const values = useStore(form.store, state => state.values);
  // As adding one: the plan is asked again as the form changes.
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
            {takesSizes(choices.records, exposure.gatewayId) && (
              <form.Field name="sizes">{field => <SizesField field={field} />}</form.Field>
            )}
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
  /** The exposures it may take the stream from: those that would not loop (`upstreamChoices`). */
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

interface SizesFieldProps {
  field: AnyFieldApi;
}

/**
 * The smaller sizes a delivery carries beside its source's picture, for readers drawing it smaller: any of Go live's,
 * by their shorter side. None is the default.
 */
const SizesField: FC<SizesFieldProps> = ({ field }) => {
  return (
    <Field>
      <FieldLabel>Smaller sizes</FieldLabel>
      <ToggleGroup
        multiple
        aria-label="Smaller sizes"
        variant="outline"
        size="sm"
        value={field.state.value}
        onValueChange={values => field.handleChange(EXPOSURE_SIZES.filter(size => values.includes(size)))}
      >
        {EXPOSURE_SIZES.map(size => (
          <ToggleGroupItem key={size} value={size}>
            {size}p
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <FieldDescription>
        Pictures beside the source’s own, for readers that draw it smaller. The camera makes each where it can,
        otherwise the connector sending it does, and only while someone watches that size. A size as large as the
        source’s is left out.
      </FieldDescription>
    </Field>
  );
};
