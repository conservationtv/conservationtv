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

import type { Route } from './+types/gateway-new-cloudflare-moq';
import { FormError } from '@/components/common/form-error';
import { CloudflareTokenFields } from '@/components/gateways/gateway-dialogs';
import {
  CLOUDFLARE_MOQ_KIND,
  CLOUDFLARE_RELAY_REGISTERED,
  CLOUDFLARE_TOKEN_FIELDS,
  EMPTY_CLOUDFLARE_RELAY
} from '@/components/gateways/gateways';
import { CloudflareMoqGatewaySchema } from '@/forms/schemas';
import { TextField } from '@/forms/text-field';
import { useDialog } from '@/hooks/use-dialog';
import { conflictAs } from '@/lib/conflict';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useCreateGateway } from '@/queries/gateways';

export const meta: Route.MetaFunction = () => [{ title: 'Add a Cloudflare MoQ relay · conservation.tv studio' }];

/**
 * Adding a Cloudflare MoQ relay, as a dialog over the gateways page at `gateways/new/cloudflare-moq`, closing back to
 * the list once it is made. Everything but its name is copied from the relay's page in Cloudflare, and kept secret:
 * never shown again.
 */
const GatewayNewCloudflareMoqRoute: FC = () => {
  const organisationId = useOrganisationId();
  const create = useCreateGateway(organisationId);
  const form = useForm({
    defaultValues: EMPTY_CLOUDFLARE_RELAY,
    validators: { onSubmit: CloudflareMoqGatewaySchema },
    onSubmit: ({ value }) => {
      const relay = CloudflareMoqGatewaySchema.parse(value);
      dialog.mutate({ kind: CLOUDFLARE_MOQ_KIND, networkId: null, ...relay });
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
            <DialogTitle>Add a Cloudflare MoQ relay</DialogTitle>
            <DialogDescription>
              A relay in your own Cloudflare account, which your streams are published to and watched from over MoQ.
              Copy its two tokens from its page in Cloudflare. They are kept secret, and never shown here again.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            <form.Field name="name">
              {field => <TextField field={field} label="Name" placeholder="Cloudflare relay" autoComplete="off" />}
            </form.Field>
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
            <FormError error={conflictAs(create.error, CLOUDFLARE_RELAY_REGISTERED)} />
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

export default GatewayNewCloudflareMoqRoute;
