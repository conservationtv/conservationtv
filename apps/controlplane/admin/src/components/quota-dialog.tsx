import { useState, type FC, type FormEvent, type ReactNode } from 'react';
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
import { useSetQuota, type Quota } from '@/queries/quotas';

/** The monthly data limit is entered in gigabytes (as formatBytes writes them, of 1024³ bytes) and kept in bytes. */
const GIGABYTE = 1024 ** 3;

/** A limit field's value as the API takes it: blank is unlimited (null). */
function limitOf(text: string, unit: number): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return Math.round(Number(trimmed) * unit);
}

/** A limit as its field shows it: unlimited is blank. */
function fieldOf(limit: number | null | undefined, unit: number): string {
  if (limit === null || limit === undefined) return '';
  return String(Math.round((limit / unit) * 1000) / 1000);
}

export interface QuotaDialogProps {
  /** The quota being changed; absent to set a new one, whose namespace and organisation are asked for. */
  quota?: Quota;
  /** The label of the button opening it. */
  children: ReactNode;
}

/**
 * Setting an organisation's limits: its sessions open at once, and its data in a calendar month. Blank is unlimited.
 * New sessions are held to them at once, and live ones at their next revalidation.
 */
export const QuotaDialog: FC<QuotaDialogProps> = ({ quota, children }) => {
  const set = useSetQuota();
  const creating = quota === undefined;
  const [open, setOpen] = useState(false);
  const [namespace, setNamespace] = useState(quota?.namespace ?? '');
  const [organisation, setOrganisation] = useState(quota?.organisation ?? '');
  const [sessions, setSessions] = useState(fieldOf(quota?.max_sessions, 1));
  const [gigabytes, setGigabytes] = useState(fieldOf(quota?.max_monthly_bytes, GIGABYTE));
  const openChange = (next: boolean) => {
    setOpen(next);
    if (!next) set.reset();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = {
      namespace: namespace.trim(),
      organisation: organisation.trim(),
      max_sessions: limitOf(sessions, 1),
      max_monthly_bytes: limitOf(gigabytes, GIGABYTE)
    };
    set.mutate(input, { onSuccess: () => setOpen(false) });
  };
  return (
    <Dialog open={open} onOpenChange={openChange}>
      <DialogTrigger render={creating ? <Button /> : <Button variant="ghost" size="sm" />}>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{creating ? 'New quota' : `${quota.organisation}’s quota`}</DialogTitle>
            <DialogDescription>
              Leave a limit blank for no limit. New sessions are held to it at once, and live ones at their next
              revalidation.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {creating && (
              <>
                <Field>
                  <FieldLabel htmlFor="quota-namespace">Namespace</FieldLabel>
                  <Input
                    id="quota-namespace"
                    value={namespace}
                    onChange={event => setNamespace(event.target.value)}
                    placeholder="staging"
                    required
                    autoComplete="off"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="quota-organisation">Organisation</FieldLabel>
                  <Input
                    id="quota-organisation"
                    value={organisation}
                    onChange={event => setOrganisation(event.target.value)}
                    required
                    autoComplete="off"
                  />
                </Field>
              </>
            )}
            <Field>
              <FieldLabel htmlFor="quota-sessions">Max sessions</FieldLabel>
              <Input
                id="quota-sessions"
                type="number"
                min={0}
                step={1}
                value={sessions}
                onChange={event => setSessions(event.target.value)}
                placeholder="Unlimited"
              />
              <FieldDescription>Publisher and viewer sessions open at once. Monitors aren’t counted.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="quota-bytes">Max monthly data (GB)</FieldLabel>
              <Input
                id="quota-bytes"
                type="number"
                min={0}
                step="any"
                value={gigabytes}
                onChange={event => setGigabytes(event.target.value)}
                placeholder="Unlimited"
              />
              <FieldDescription>Sent and received in a calendar month (UTC).</FieldDescription>
            </Field>
            <MutationError error={set.error} />
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" loading={set.isPending}>
              Save quota
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
