import type { ComponentProps, FC, ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Field, FieldLabel } from '@conservationtv/ui/components/field';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';

import { isRelayGateway } from '@/components/gateways/gateways';
import { useOrganisationId } from '@/hooks/use-organisation';
import { gatewayListQueryOptions } from '@/queries/gateways';

export interface RelayFieldProps extends Omit<ComponentProps<typeof NativeSelect>, 'children'> {
  id: string;
  /** The field's label. */
  children: ReactNode;
}

/**
 * Which of the organisation's IRLrelays relays an encoder sends to, if any: none (the default, an empty value), or one
 * by its gateway ID. A relay holds one stream at a time and is never chosen for one, so its person names it here; the
 * API refuses one that holds another stream. Nothing at all while the organisation has no relay.
 */
export const RelayField: FC<RelayFieldProps> = ({ id, children, ...props }) => {
  const organisationId = useOrganisationId();
  const { data: gateways } = useSuspenseQuery(gatewayListQueryOptions(organisationId));
  const relays = gateways.filter(isRelayGateway);
  if (relays.length === 0) return null;
  return (
    <Field>
      <FieldLabel htmlFor={id}>{children}</FieldLabel>
      <NativeSelect id={id} className="w-full" {...props}>
        <NativeSelectOption value="">No relay</NativeSelectOption>
        {relays.map(relay => (
          <NativeSelectOption key={relay.id} value={relay.id}>
            Through {relay.name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </Field>
  );
};
