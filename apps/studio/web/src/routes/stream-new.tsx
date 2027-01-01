import { Suspense, useDeferredValue, type ComponentProps, type FC, type ReactNode } from 'react';
import { useForm, useStore } from '@tanstack/react-form';
import { useSuspenseQueries } from '@tanstack/react-query';
import { CloudIcon, HardDrivesIcon, VideoCameraIcon } from '@phosphor-icons/react';
import { useNavigate } from 'react-router';
import type { Camera, Network } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { Checkbox } from '@conservationtv/ui/components/checkbox';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList
} from '@conservationtv/ui/components/combobox';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle
} from '@conservationtv/ui/components/field';
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { RadioGroup, RadioGroupItem } from '@conservationtv/ui/components/radio-group';
import { Skeleton } from '@conservationtv/ui/components/skeleton';
import { cn } from '@conservationtv/ui/lib/utils';

import type { Route } from './+types/stream-new';
import { FormError } from '@/components/common/form-error';
import { BackLink, Page, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { PublisherOptions } from '@/components/streams/publisher-options';
import type { ListedGateway } from '@/components/streams/stream-detail';
import {
  StreamProposalDiagram,
  StreamProposalSubmit,
  StreamProposalSummary
} from '@/components/streams/stream-proposal';
import { CodeField } from '@/forms/code-field';
import {
  NewStreamSchema,
  StreamSourceSchema,
  type NewStream,
  type NewStreamInput,
  type StreamSource
} from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { cameraListQueryOptions } from '@/queries/cameras';
import { deviceListQueryOptions } from '@/queries/devices';
import { gatewayListQueryOptions } from '@/queries/gateways';
import { networkListQueryOptions } from '@/queries/networks';
import { gatewayRecordsOf, planQueryOptions, type GatewayRecords, type StreamAsk } from '@/queries/plan';
import { useCreateStreamDelivered } from '@/queries/streams';

export const meta: Route.MetaFunction = () => [{ title: 'New stream · conservation.tv studio' }];

/**
 * Creating a stream: its name, where it comes from (a camera, or whatever publishes to it), and where it is delivered
 * from the start, drawn as it will be delivered before anything is made. Administrators only.
 */
const StreamNewRoute: FC = () => {
  return (
    <Page className="gap-6">
      <BackLink to="../../cameras" relative="path">
        Cameras
      </BackLink>
      <PageHeader>
        <PageHeading>
          <PageTitle>New published stream</PageTitle>
          <PageDescription>
            A stream that is published to, from a phone, a backpack or an encoder, delivered to the gateways it is read
            from. A camera needs none made here: it comes with its own.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <Suspense fallback={<PageLoading />}>
        <NewStreamGate />
      </Suspense>
    </Page>
  );
};

export default StreamNewRoute;

/** The form for those who may make a stream and its deliveries; everyone else is told who can make one. */
const NewStreamGate: FC = () => {
  const canCreateStreams = usePermissionCheck('streams.create', 'exposures.create');
  if (canCreateStreams) return <NewStreamForm />;
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <VideoCameraIcon />
        </EmptyMedia>
        <EmptyTitle>Only administrators create streams</EmptyTitle>
        <EmptyDescription>Ask an administrator of this organisation to add it.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

/**
 * The new stream's fields and the delivery they amount to, which the API proposes as they change and makes with the
 * stream, in one write: a delivery it refuses refuses the stream, and the form says why.
 */
const NewStreamForm: FC = () => {
  const organisationId = useOrganisationId();
  const navigate = useNavigate();
  const [camerasQuery, devicesQuery, gatewaysQuery, networksQuery, recordsQuery] = useSuspenseQueries({
    queries: [
      cameraListQueryOptions(organisationId),
      deviceListQueryOptions(organisationId),
      gatewayListQueryOptions(organisationId),
      networkListQueryOptions(organisationId),
      { ...planQueryOptions(organisationId), select: gatewayRecordsOf }
    ]
  });
  const cameras = camerasQuery.data;
  const gateways = gatewaysQuery.data;
  const networks = networksQuery.data;
  const create = useCreateStreamDelivered(organisationId);
  const defaultValues: NewStreamInput = {
    name: '',
    code: '',
    source: 'publisher',
    cameraId: '',
    publisherDeviceId: '',
    deliveries: []
  };
  /** What the form's values ask for: the camera chosen, the gateways open to it, and those of them chosen. */
  const askOf = (values: NewStreamInput) => {
    const camera = values.source === 'camera' ? cameras.find(({ id }) => id === values.cameraId) : undefined;
    const candidates = candidateGateways(gateways, recordsQuery.data, camera);
    const chosen = values.deliveries.filter(delivery => candidates.some(({ id }) => id === delivery.gatewayId));
    const ask: StreamAsk = {
      sourceDeviceId: camera?.id ?? null,
      gatewayIds: chosen.map(delivery => delivery.gatewayId),
      publisherDeviceId: values.source === 'publisher' ? values.publisherDeviceId || null : null
    };
    return { candidates, ask };
  };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: NewStreamSchema },
    onSubmit: ({ value }) => {
      const stream: NewStream = NewStreamSchema.parse(value);
      const { ask } = askOf(value);
      create.mutate(
        { name: stream.name, code: stream.code, ...ask },
        { onSuccess: made => navigate(`../${made.id}`, { relative: 'path' }) }
      );
    }
  });
  const values = useStore(form.store, state => state.values);
  const { candidates, ask: asked } = askOf(values);
  // The proposal is asked for again as the form changes; what was proposed last stays drawn until the next arrives.
  const sourceDeviceId = useDeferredValue(asked.sourceDeviceId);
  const publisherDeviceId = useDeferredValue(asked.publisherDeviceId);
  const gatewayKey = useDeferredValue(asked.gatewayIds.join(','));
  const ask: StreamAsk = {
    sourceDeviceId,
    publisherDeviceId,
    gatewayIds: gatewayKey === '' ? [] : gatewayKey.split(',')
  };
  const names = new Map([
    ...devicesQuery.data.map(device => [device.id, device.name] as const),
    ...gateways.map(gateway => [gateway.id, gateway.name] as const)
  ]);
  return (
    <>
      <form
        className="flex flex-col gap-10"
        onSubmit={event => {
          event.preventDefault();
          form.handleSubmit();
        }}
      >
        <FieldGroup className="max-w-md">
          <form.Field name="name">
            {field => <TextField field={field} label="Name" placeholder="Hide feeder" autoComplete="off" />}
          </form.Field>
          <form.Field name="code">
            {field => (
              <CodeField
                field={field}
                label="Short code"
                placeholder="HIDE"
                maxLength={4}
                className="w-24"
                description="Optional. Up to four letters and digits, unique among your streams: what a show’s controls and chat call it by."
              />
            )}
          </form.Field>
        </FieldGroup>
        <form.Field name="source">
          {field => (
            <FieldSet>
              <FieldLegend>Source</FieldLegend>
              <FieldDescription>Where the picture comes from.</FieldDescription>
              <RadioGroup
                className="grid-cols-1 sm:grid-cols-2"
                value={field.state.value}
                onValueChange={value => field.handleChange(StreamSourceSchema.parse(value))}
              >
                <SourceCard value="publisher" title="Publisher">
                  Published to a gateway from a phone, a backpack, a PC or OBS.
                </SourceCard>
                <SourceCard value="camera" title="Camera">
                  Another stream from a camera you have. A new camera already comes with its stream.
                </SourceCard>
              </RadioGroup>
            </FieldSet>
          )}
        </form.Field>
        {values.source === 'camera' ? (
          <form.Field name="cameraId">
            {field => (
              <Field data-invalid={field.state.meta.isTouched && !field.state.meta.isValid}>
                <FieldLabel htmlFor="camera-search">Camera</FieldLabel>
                <CameraPicker
                  cameras={cameras}
                  networks={networks}
                  value={field.state.value}
                  onChange={cameraId => field.handleChange(cameraId)}
                />
                <FieldDescription>
                  Cameras are added on the Cameras page, each with a stream of its own.
                </FieldDescription>
                {field.state.meta.isTouched && <FieldError errors={field.state.meta.errors} />}
              </Field>
            )}
          </form.Field>
        ) : (
          <form.Field name="publisherDeviceId">
            {field => (
              <SelectField
                field={field}
                label="Published by"
                className="max-w-md"
                description="The device that sends it: a connector running OBS, or a browser. Nothing sends it until one is pinned, here or later on its page."
              >
                <NativeSelectOption value="">None yet</NativeSelectOption>
                <PublisherOptions devices={devicesQuery.data} />
              </SelectField>
            )}
          </form.Field>
        )}
        <form.Field name="deliveries" mode="array">
          {deliveriesField => (
            <FieldSet>
              <FieldLegend>Delivery</FieldLegend>
              <FieldDescription>
                Where it goes from the start. On a network, the connector serves it to readers there; conservation.tv
                makes it watchable anywhere.
              </FieldDescription>
              <div className="flex flex-col gap-2">
                {candidates.map(gateway => {
                  // A gateway is chosen while the form holds a delivery to it, at `index`; ticking adds one,
                  // unticking removes it.
                  const index = values.deliveries.findIndex(delivery => delivery.gatewayId === gateway.id);
                  return (
                    <DeliveryCard key={gateway.id}>
                      <DeliveryCardHeader gateway={gateway} networks={networks}>
                        <Checkbox
                          checked={index >= 0}
                          aria-label={`Deliver to ${gateway.name}`}
                          onCheckedChange={checked =>
                            checked
                              ? deliveriesField.pushValue({ gatewayId: gateway.id })
                              : deliveriesField.removeValue(index)
                          }
                        />
                      </DeliveryCardHeader>
                    </DeliveryCard>
                  );
                })}
              </div>
            </FieldSet>
          )}
        </form.Field>
        <section className="flex flex-col gap-3" aria-label="How it will be delivered">
          <Suspense fallback={<Skeleton className="h-28 w-full" />}>
            <StreamProposalDiagram ask={ask} devices={devicesQuery.data} gateways={gateways} networks={networks} />
            <StreamProposalSummary ask={ask} names={names} />
          </Suspense>
        </section>
        <div className="flex flex-col items-start gap-3">
          <FormError error={create.error} />
          <Suspense
            fallback={
              <Button type="submit" disabled>
                Create stream
              </Button>
            }
          >
            <StreamProposalSubmit ask={ask} loading={create.isPending}>
              Create stream
            </StreamProposalSubmit>
          </Suspense>
        </div>
      </form>
    </>
  );
};

interface SourceCardProps {
  value: StreamSource;
  title: string;
  children: ReactNode;
}

/** One kind of source, as a large card: its name over a line about it, with its radio at the corner. */
const SourceCard: FC<SourceCardProps> = ({ value, title, children }) => {
  return (
    <FieldLabel htmlFor={`source-${value}`}>
      <Field orientation="horizontal" className="p-3!">
        <FieldContent>
          <FieldTitle className="text-custom-13">{title}</FieldTitle>
          <FieldDescription>{children}</FieldDescription>
        </FieldContent>
        <RadioGroupItem value={value} id={`source-${value}`} />
      </Field>
    </FieldLabel>
  );
};

interface CameraPickerProps {
  cameras: Camera[];
  networks: Network[];
  /** The chosen camera's ID, or the empty string. */
  value: string;
  onChange: (cameraId: string) => void;
}

/** Searches the organisation's cameras by name, each shown with the network it is on. */
const CameraPicker: FC<CameraPickerProps> = ({ cameras, networks, value, onChange }) => {
  const nameOf = (cameraId: string) => cameras.find(camera => camera.id === cameraId)?.device?.name ?? 'Unnamed camera';
  return (
    <Combobox
      items={cameras.map(camera => camera.id)}
      value={value || null}
      onValueChange={cameraId => onChange(cameraId ?? '')}
      itemToStringLabel={nameOf}
    >
      <ComboboxInput id="camera-search" className="flex-1" placeholder="Search your cameras" showClear />
      <ComboboxContent>
        <ComboboxEmpty>{cameras.length > 0 ? 'No cameras match.' : 'No cameras yet: add one.'}</ComboboxEmpty>
        <ComboboxList>
          {(cameraId: string) => (
            <ComboboxItem key={cameraId} value={cameraId}>
              {nameOf(cameraId)}
              <span className="text-muted-foreground">{cameraNetworkName(cameras, networks, cameraId)}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
};

/** The name of the network a camera is on: nothing when the camera, its device or its network is missing. */
function cameraNetworkName(cameras: Camera[], networks: Network[], cameraId: string): string {
  const networkId = cameras.find(camera => camera.id === cameraId)?.device?.networkId;
  return networks.find(network => network.id === networkId)?.name ?? '';
}

/** A gateway the stream could go to: its header, then what it is to offer once chosen. */
const DeliveryCard: FC<ComponentProps<'div'>> = ({ className, ...props }) => {
  return (
    <div className={cn('flex flex-col gap-3 rounded-lg border border-border px-3 py-2.5', className)} {...props} />
  );
};

interface DeliveryCardHeaderProps {
  gateway: ListedGateway;
  networks: Network[];
  /** What chooses it: its checkbox, first in the row. */
  children: ReactNode;
}

/** The gateway, where it is, and what chooses it, as one label. */
const DeliveryCardHeader: FC<DeliveryCardHeaderProps> = ({ gateway, networks, children }) => {
  const network = networks.find(candidate => candidate.id === gateway.networkId);
  return (
    <FieldLabel className="items-center font-normal has-data-checked:bg-transparent [&>svg]:size-4 [&>svg]:text-custom-icon-stream">
      {children}
      {gateway.networkId === null ? <CloudIcon aria-hidden="true" /> : <HardDrivesIcon aria-hidden="true" />}
      <span className="text-custom-13 text-foreground">{gateway.name}</span>
      <span className="text-custom-12 text-custom-text-secondary">
        {network ? `on ${network.name}` : 'on the internet'}
      </span>
    </FieldLabel>
  );
};

/**
 * The gateways a stream can go to, in delivery order: those on the camera's network, then the internet's; without a
 * camera chosen, or for a publisher's stream, every network's. Only those published to at all, as the plan reads them
 * (`records`). Whether a stream like this one can go to each is the plan's to say, in the proposal.
 */
function candidateGateways(
  gateways: ListedGateway[],
  records: GatewayRecords,
  camera: Camera | undefined
): ListedGateway[] {
  const networkId = camera?.device?.networkId;
  // What a gateway takes is the plan's to say: one that could never run is offered, and the proposal says why.
  const open = gateways.filter(gateway => (records.get(gateway.id)?.accepts.length ?? 0) > 0);
  const onNetworks = open.filter(
    gateway => gateway.networkId !== null && (networkId === undefined || gateway.networkId === networkId)
  );
  return [...onNetworks, ...open.filter(gateway => gateway.networkId === null)];
}
