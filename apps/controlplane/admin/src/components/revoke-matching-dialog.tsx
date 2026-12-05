import { useState, type FC, type FormEvent } from 'react';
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
import { Input } from '@conservationtv/ui/components/input';

import { MutationError } from '@/components/api-error';
import { useRevokeMatchingGrants } from '@/queries/grants';

/** A field's text, or undefined when it is blank: the API treats an absent target part as "any". */
function given(value: string): string | undefined {
  const text = value.trim();
  return text === '' ? undefined : text;
}

export interface RevokeMatchingDialogProps {
  /** What the grants list is filtered by, to start from. */
  namespace?: string;
  organisation?: string;
  subject?: string;
}

/**
 * Revoking every unrevoked grant in a namespace for a subject, an organisation, or both: a leaked device, an
 * organisation removed. Their Iroh leases stop admitting at once, and their MoQ sessions close at their next
 * revalidation.
 */
export const RevokeMatchingDialog: FC<RevokeMatchingDialogProps> = props => {
  const revoke = useRevokeMatchingGrants();
  const [open, setOpen] = useState(false);
  const [namespace, setNamespace] = useState(props.namespace ?? '');
  const [organisation, setOrganisation] = useState(props.organisation ?? '');
  const [subject, setSubject] = useState(props.subject ?? '');
  const [revoked, setRevoked] = useState<number | undefined>(undefined);
  const targeted = given(organisation) !== undefined || given(subject) !== undefined;
  const openChange = (next: boolean) => {
    setOpen(next);
    if (next) return;
    setRevoked(undefined);
    revoke.reset();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = { namespace: namespace.trim(), organisation: given(organisation), subject: given(subject) };
    revoke.mutate(target, { onSuccess: count => setRevoked(count) });
  };
  return (
    <Dialog open={open} onOpenChange={openChange}>
      <DialogTrigger render={<Button variant="destructive" />}>Revoke all for…</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Revoke matching grants</DialogTitle>
            <DialogDescription>
              Revokes every unrevoked grant in the namespace for the subject, the organisation, or both. Their Iroh
              leases stop admitting at once, and their MoQ sessions close at their next revalidation.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="revoke-namespace">Namespace</FieldLabel>
              <Input
                id="revoke-namespace"
                value={namespace}
                onChange={event => setNamespace(event.target.value)}
                placeholder="staging"
                required
                autoComplete="off"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="revoke-organisation">Organisation</FieldLabel>
              <Input
                id="revoke-organisation"
                value={organisation}
                onChange={event => setOrganisation(event.target.value)}
                autoComplete="off"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="revoke-subject">Subject</FieldLabel>
              <Input
                id="revoke-subject"
                value={subject}
                onChange={event => setSubject(event.target.value)}
                autoComplete="off"
              />
              <FieldDescription>Name an organisation, a subject, or both.</FieldDescription>
            </Field>
            <MutationError error={revoke.error} />
            {revoked !== undefined && (
              <p className="text-custom-13">
                Revoked {revoked} grant{revoked === 1 ? '' : 's'}.
              </p>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" variant="destructive" disabled={!targeted} loading={revoke.isPending}>
              Revoke
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
