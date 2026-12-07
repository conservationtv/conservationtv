import type { FC, ReactNode } from 'react';
import { useForm } from '@tanstack/react-form';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Checkbox } from '@conservationtv/ui/components/checkbox';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet
} from '@conservationtv/ui/components/field';
import { NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { ALERT_DESTINATION_KIND_DETAILS } from '@/components/alerts/alerts';
import {
  ALERT_DESTINATION_KINDS,
  AlertDestinationSettingsSchema,
  type AlertDestinationSettings,
  type AlertDestinationSettingsInput
} from '@/forms/schemas';
import { SelectField } from '@/forms/select-field';
import { TextField } from '@/forms/text-field';
import { useOrganisationId } from '@/hooks/use-organisation';
import { networkListQueryOptions } from '@/queries/networks';

export interface AlertDestinationFormProps {
  /** What the form starts from: a new destination's defaults, or a stored destination with where it reaches. */
  defaultValues: AlertDestinationSettingsInput;
  /** The kinds it may be: every kind for a new one, its own for one that exists, which can't change. */
  kinds: readonly AlertDestinationSettingsInput['kind'][];
  /** Called with the destination as the API takes it, once the form is sent and valid. */
  onSubmit: (destination: AlertDestinationSettings) => void;
  /** What follows the fields: why it was refused, and the button that sends it. */
  children: ReactNode;
}

/**
 * An alert destination's form, for adding one and for changing one: its name, its kind and where it reaches, and the
 * networks whose incidents it is sent, or every network's.
 */
export const AlertDestinationForm: FC<AlertDestinationFormProps> = ({ defaultValues, kinds, onSubmit, children }) => {
  const organisationId = useOrganisationId();
  const networksQuery = useSuspenseQuery(networkListQueryOptions(organisationId));
  const networks = networksQuery.data;
  // A network deleted since is no choice: it is left out, so it is neither shown nor sent back.
  const known = new Set(networks.map(network => network.id));
  const form = useForm({
    defaultValues: { ...defaultValues, networkIds: defaultValues.networkIds.filter(id => known.has(id)) },
    validators: { onSubmit: AlertDestinationSettingsSchema },
    onSubmit: ({ value }) => onSubmit(AlertDestinationSettingsSchema.parse(value))
  });
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        form.handleSubmit();
      }}
    >
      <FieldGroup className="py-4">
        <form.Field name="name">
          {field => <TextField field={field} label="Name" placeholder="Site team" autoComplete="off" />}
        </form.Field>
        <form.Field name="kind">
          {field => (
            <SelectField
              field={field}
              label="Kind"
              description={ALERT_DESTINATION_KIND_DETAILS[field.state.value].description}
              disabled={kinds.length === 1}
            >
              {ALERT_DESTINATION_KINDS.filter(kind => kinds.includes(kind)).map(kind => (
                <NativeSelectOption key={kind} value={kind}>
                  {ALERT_DESTINATION_KIND_DETAILS[kind].label}
                </NativeSelectOption>
              ))}
            </SelectField>
          )}
        </form.Field>
        <form.Subscribe selector={state => state.values.kind}>
          {kind =>
            kind === 'email' ? (
              <form.Field name="recipients">
                {field => (
                  <TextField
                    field={field}
                    label="Send to"
                    placeholder="site@example.org, ranger@example.org"
                    description="Up to 10 addresses, separated by commas."
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                )}
              </form.Field>
            ) : (
              <form.Field name="url">
                {field => (
                  <TextField
                    field={field}
                    label={kind === 'discord' ? 'Channel webhook URL' : 'URL'}
                    placeholder={
                      kind === 'discord' ? 'https://discord.com/api/webhooks/…' : 'https://example.org/hooks/alerts'
                    }
                    description={
                      kind === 'discord'
                        ? 'From the channel’s settings in Discord, under Integrations → Webhooks.'
                        : 'Each delivery is signed (Standard Webhooks). The signing secret is shown under Edit once it’s added.'
                    }
                    inputMode="url"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                )}
              </form.Field>
            )
          }
        </form.Subscribe>
        <FieldSet>
          <FieldLegend variant="label">Networks</FieldLegend>
          <FieldDescription>
            Only incidents about something on these networks: a device on one, a delivery from one, or an output whose
            agent is on one. Something on no network, like a channel, reaches only destinations for every network.
          </FieldDescription>
          <form.Field name="everyNetwork">
            {field => (
              <Field orientation="horizontal">
                <Checkbox
                  id="alert-every-network"
                  checked={field.state.value}
                  onCheckedChange={checked => field.handleChange(checked)}
                />
                <FieldLabel htmlFor="alert-every-network">Every network</FieldLabel>
              </Field>
            )}
          </form.Field>
          <form.Subscribe selector={state => state.values.everyNetwork}>
            {everyNetwork =>
              !everyNetwork && (
                <form.Field name="networkIds">
                  {field => {
                    const invalid = field.state.meta.isTouched && !field.state.meta.isValid;
                    const chosen = field.state.value;
                    return (
                      <>
                        {networks.map(network => (
                          <Field key={network.id} orientation="horizontal" className="ps-6">
                            <Checkbox
                              id={`alert-network-${network.id}`}
                              checked={chosen.includes(network.id)}
                              onCheckedChange={checked =>
                                field.handleChange(
                                  checked ? [...chosen, network.id] : chosen.filter(id => id !== network.id)
                                )
                              }
                            />
                            <FieldLabel htmlFor={`alert-network-${network.id}`}>{network.name}</FieldLabel>
                          </Field>
                        ))}
                        {networks.length === 0 && (
                          <FieldDescription className="ps-6">The organisation has no networks yet.</FieldDescription>
                        )}
                        {invalid && <FieldError errors={field.state.meta.errors} />}
                      </>
                    );
                  }}
                </form.Field>
              )
            }
          </form.Subscribe>
        </FieldSet>
        {children}
      </FieldGroup>
    </form>
  );
};
