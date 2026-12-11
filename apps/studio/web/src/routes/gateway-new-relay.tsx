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

import type { Route } from './+types/gateway-new-relay';
import { FormError } from '@/components/common/form-error';
import { RelayFields, RelayProtocolOptions } from '@/components/gateways/gateway-dialogs';
import { EMPTY_RELAY, IRLRELAYS_KIND, RELAY_FIELDS, RELAY_REGISTERED } from '@/components/gateways/gateways';
import { RelayGatewaySchema } from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { conflictAs } from '@/lib/conflict';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useCreateGateway } from '@/queries/gateways';

export const meta: Route.MetaFunction = () => [{ title: 'Add an IRLrelays relay · conservation.tv studio' }];

/**
 * Adding an IRLrelays relay, as a dialog over the gateways page at `gateways/new/irlrelays`, closing back to the list
 * once it is made. Everything but its name is copied from the relay's dashboard, and kept secret: never shown again.
 */
const GatewayNewRelayRoute: FC = () => {
  const organisationId = useOrganisationId();
  const create = useCreateGateway(organisationId);
  const form = useForm({
    defaultValues: EMPTY_RELAY,
    validators: { onSubmit: RelayGatewaySchema },
    onSubmit: ({ value }) => {
      const relay = RelayGatewaySchema.parse(value);
      dialog.mutate({ kind: IRLRELAYS_KIND, networkId: null, ...relay });
    }
  });
  const dialog = useDialog(create, { closeTo: '..' });
  return (
    <Dialog {...dialog.props}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form
          onSubmit={event => {
            event.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add an IRLrelays relay</DialogTitle>
            <DialogDescription>
              A hosted relay a phone or bonded encoder sends one stream to, which your outputs read back by the same
              protocol. Copy each address from the relay’s dashboard. They are kept secret, and never shown here again.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Field relay" autoComplete="off" />}
            </form.Field>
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
            <FormError error={conflictAs(create.error, RELAY_REGISTERED)} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={create.isPending}>
              Add relay
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default GatewayNewRelayRoute;
