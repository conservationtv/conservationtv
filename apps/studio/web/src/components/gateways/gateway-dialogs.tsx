import type { FC, ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import type { Network } from '@conservationtv/studio-sdk';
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
import { FieldDescription, FieldGroup, FieldLegend, FieldSet } from '@conservationtv/ui/components/field';
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { FormError } from '@/components/common/form-error';
import { NetworkOptions } from '@/components/devices/network-options';
import {
  CLOUDFLARE_RELAY_REGISTERED,
  CLOUDFLARE_TOKEN_FIELDS,
  EMPTY_CLOUDFLARE_RELAY,
  EMPTY_RELAY,
  GATEWAY_PROTOCOLS,
  gatewayInputOf,
  RELAY_FIELDS,
  RELAY_PROTOCOLS,
  RELAY_REGISTERED,
  relayProtocolOf,
  type ListedGateway
} from '@/components/gateways/gateways';
import { CloudflareMoqGatewaySchema, GatewaySchema, RelayGatewaySchema } from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { conflictAs } from '@/lib/conflict';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useDeleteGateway, useUpdateGateway } from '@/queries/gateways';

// Changing and removing the organisation's own gateways (adding one is its own route: gateway-new, gateway-new-relay
// and gateway-new-cloudflare-moq): MediaMTX servers its agents run, IRLrelays relays, and Cloudflare MoQ relays. The
// built-in gateway is never changed.

export interface GatewayUrlFieldsProps {
  /** A field for each protocol. */
  children: ReactNode;
}

/** The URL overrides, two to a row, under what they are for. */
export const GatewayUrlFields: FC<GatewayUrlFieldsProps> = ({ children }) => {
  return (
    <FieldSet>
      <FieldLegend variant="label">URL overrides</FieldLegend>
      <FieldDescription>
        Where each protocol’s server is reached, in place of what its connector registers: for a reverse proxy in front
        of it, say. Leave them empty to use what it registers.
      </FieldDescription>
      <div className="grid grid-cols-2 gap-4">{children}</div>
    </FieldSet>
  );
};

export interface RelayFieldsProps {
  /** A field for each of what the relay's dashboard gives. */
  children: ReactNode;
}

/** What a relay's dashboard gives, under what it is for. */
export const RelayFields: FC<RelayFieldsProps> = ({ children }) => {
  return (
    <FieldSet>
      <FieldLegend variant="label">From the relay’s dashboard</FieldLegend>
      <FieldDescription>
        A relay plays back only by the protocol it is published by, so its addresses come in pairs: where SRTLA or SRT
        publishes and its SRT playback URL, and its RTMP server and stream key and its RTMP playback URL. Give the pair
        it is used by, and the other too if you like. Then, for whether it is live, the private stats URL NOALBS reads.
      </FieldDescription>
      <div className="flex flex-col gap-4">{children}</div>
    </FieldSet>
  );
};

/** The pairs a relay can be used by, as choices for a SelectField. */
export const RelayProtocolOptions: FC = () => {
  return (
    <>
      {RELAY_PROTOCOLS.map(({ protocol, label }) => (
        <NativeSelectOption key={protocol} value={protocol}>
          {label}
        </NativeSelectOption>
      ))}
    </>
  );
};

export interface CloudflareTokenFieldsProps {
  /** A field for each of the relay's connection tokens. */
  children: ReactNode;
}

/** A Cloudflare relay's connection tokens, under where they come from and what holding one allows. */
export const CloudflareTokenFields: FC<CloudflareTokenFieldsProps> = ({ children }) => {
  return (
    <FieldSet>
      <FieldLegend variant="label">From the relay’s page in Cloudflare</FieldLegend>
      <FieldDescription>
        Its two connection tokens, under Media, Realtime, MoQ Relay. A token covers the whole relay: whoever is given
        one can watch every stream delivered there until it expires, a year at most after Cloudflare issued it.
      </FieldDescription>
      <div className="flex flex-col gap-4">{children}</div>
    </FieldSet>
  );
};

export interface GatewayDialogProps {
  gateway: ListedGateway;
}

export interface EditGatewayDialogProps extends GatewayDialogProps {
  networks: Network[];
}

/**
 * Renames the gateway, moves it, or changes its URL overrides; the form starts from what is stored each time. Its kind
 * is what it was made as.
 */
export const EditGatewayDialog: FC<EditGatewayDialogProps> = ({ gateway, networks }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateGateway(organisationId);
  const form = useForm({
    defaultValues: gatewayInputOf(gateway),
    validators: { onSubmit: GatewaySchema },
    onSubmit: ({ value }) => dialog.mutate({ gatewayId: gateway.id, ...GatewaySchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Edit</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="truncate">Edit {gateway.name}</DialogTitle>
            <DialogDescription>Its network’s active connector runs it.</DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            {/* Most organisations have one network, which the gateway is then on: there is nothing to choose. */}
            {networks.length > 1 && (
              <form.Field name="networkId">
                {field => (
                  <SelectField field={field} label="Network">
                    <NetworkOptions networks={networks} />
                  </SelectField>
                )}
              </form.Field>
            )}
            <GatewayUrlFields>
              {GATEWAY_PROTOCOLS.map(({ protocol, label }) => (
                <form.Field key={protocol} name={`urls.${protocol}`}>
                  {field => <TextField field={field} label={label} autoComplete="off" spellCheck={false} />}
                </form.Field>
              ))}
            </GatewayUrlFields>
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

/**
 * Renames an IRLrelays relay and replaces what its dashboard gives, whole: none of it is ever read back, so the form
 * starts empty but for its name, and every address is entered again. Another relay's addresses are refused while that
 * relay is one of the organisation's gateways too, and it says so.
 */
export const EditRelayDialog: FC<GatewayDialogProps> = ({ gateway }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateGateway(organisationId);
  const form = useForm({
    defaultValues: { ...EMPTY_RELAY, name: gateway.name, protocol: relayProtocolOf(gateway) },
    validators: { onSubmit: RelayGatewaySchema },
    onSubmit: ({ value }) => dialog.mutate({ gatewayId: gateway.id, ...RelayGatewaySchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Edit</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="truncate">Edit {gateway.name}</DialogTitle>
            <DialogDescription>
              Its addresses are kept secret and never shown, so enter them all again from the relay’s dashboard.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            <form.Field name="protocol">
              {field => (
                <SelectField field={field} label="Used by">
                  <RelayProtocolOptions />
                </SelectField>
              )}
            </form.Field>
            <RelayFields>
              {RELAY_FIELDS.map(({ name, label, placeholder }) => (
                <form.Field key={name} name={name}>
                  {field => (
                    <TextField
                      field={field}
                      label={label}
                      placeholder={placeholder}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  )}
                </form.Field>
              ))}
            </RelayFields>
            <FormError error={conflictAs(update.error, RELAY_REGISTERED)} />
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

/**
 * Renames a Cloudflare MoQ relay and replaces its connection tokens, both: neither is ever read back, so the form
 * starts empty but for its name. Another relay's tokens are refused while that relay is one of the organisation's
 * gateways too, and it says so.
 */
export const EditCloudflareMoqDialog: FC<GatewayDialogProps> = ({ gateway }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateGateway(organisationId);
  const form = useForm({
    defaultValues: { ...EMPTY_CLOUDFLARE_RELAY, name: gateway.name },
    validators: { onSubmit: CloudflareMoqGatewaySchema },
    onSubmit: ({ value }) => dialog.mutate({ gatewayId: gateway.id, ...CloudflareMoqGatewaySchema.parse(value) })
  });
  const dialog = useDialog(update, { onOpen: () => form.reset() });
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Edit</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="truncate">Edit {gateway.name}</DialogTitle>
            <DialogDescription>
              Its tokens are kept secret and never shown, so enter both again from the relay’s page in Cloudflare.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">{field => <TextField field={field} label="Name" autoComplete="off" />}</form.Field>
            <CloudflareTokenFields>
              {CLOUDFLARE_TOKEN_FIELDS.map(({ name, label, description }) => (
                <form.Field key={name} name={name}>
                  {field => (
                    <TextField
                      field={field}
                      label={label}
                      description={description}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  )}
                </form.Field>
              ))}
            </CloudflareTokenFields>
            <FormError error={conflictAs(update.error, CLOUDFLARE_RELAY_REGISTERED)} />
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

/** Why the API refuses to delete a gateway (`in_use`), which it says only as a conflict. */
const GATEWAY_IN_USE =
  'It is still in use: a stream is delivered to it, an output is previewed at it, or an output reads its streams from it.';

/**
 * Removes the gateway once confirmed. The API refuses while a stream is still delivered to it, an output is previewed
 * at it, or an output reads its streams from it, and says so here.
 */
export const DeleteGatewayDialog: FC<GatewayDialogProps> = ({ gateway }) => {
  const organisationId = useOrganisationId();
  const remove = useDeleteGateway(organisationId);
  const dialog = useDialog(remove);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Delete</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="truncate">Delete {gateway.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            A gateway can only be deleted once no stream is delivered to it, no output is previewed at it, and no output
            reads its streams from it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={conflictAs(remove.error, GATEWAY_IN_USE)} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" loading={remove.isPending} onClick={() => dialog.mutate(gateway.id)}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
