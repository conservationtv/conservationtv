import { useState, type FC, type FormEvent, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@conservationtv/ui/components/alert';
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
import { useSetConsumer } from '@/queries/consumers';

/** A token as Pulumi makes them: 32 random bytes, in hex. */
function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export interface TokenDialogProps {
  /** The consumer whose token is replaced; absent to create one, whose namespace is asked for. */
  namespace?: string;
  /** The label of the button opening it: a primary button to create, a quiet one in a row to replace. */
  children: ReactNode;
}

/**
 * Creating a consumer, or replacing its token. Pulumi normally sets every stack's consumers on each release, so this is
 * for a consumer outside Pulumi or an emergency: the old token stops working at once, and whatever held it is refused
 * until it is given the new one.
 */
export const TokenDialog: FC<TokenDialogProps> = ({ namespace, children }) => {
  const set = useSetConsumer();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(namespace ?? '');
  const [token, setToken] = useState('');
  const [changed, setChanged] = useState<boolean | undefined>(undefined);
  const creating = namespace === undefined;
  const openChange = (next: boolean) => {
    setOpen(next);
    if (next) return;
    // Closed: start again next time, with nothing of the token kept.
    setToken('');
    setChanged(undefined);
    set.reset();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    set.mutate({ namespace: name.trim(), token }, { onSuccess: result => setChanged(result.changed) });
  };
  return (
    <Dialog open={open} onOpenChange={openChange}>
      <DialogTrigger render={creating ? <Button /> : <Button variant="ghost" size="sm" />}>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{creating ? 'New consumer' : `Replace ${namespace}’s token`}</DialogTitle>
            <DialogDescription>
              Pulumi normally sets each stack’s consumer tokens as it deploys. A new token replaces the old one at once,
              with no overlap: whatever holds the old one is refused until it is given this one.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {creating && (
              <Field>
                <FieldLabel htmlFor="consumer-namespace">Namespace</FieldLabel>
                <Input
                  id="consumer-namespace"
                  value={name}
                  onChange={event => setName(event.target.value)}
                  placeholder="preview"
                  pattern="[a-z0-9-]{1,32}"
                  required
                  autoComplete="off"
                />
                <FieldDescription>Lowercase letters, digits and hyphens. Its MoQ roots go beneath it.</FieldDescription>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="consumer-token">Token</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="consumer-token"
                  value={token}
                  onChange={event => setToken(event.target.value)}
                  minLength={32}
                  maxLength={512}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
                <Button type="button" variant="outline" onClick={() => setToken(generateToken())}>
                  Generate
                </Button>
              </div>
              <FieldDescription>
                At least 32 printable characters. Copy it now: gatekeeper keeps only its digest.
              </FieldDescription>
            </Field>
            <MutationError error={set.error} />
            {changed !== undefined && (
              <Alert>
                <AlertDescription>
                  {changed ? 'Saved: the new token works now, and the old one doesn’t.' : 'That is already its token.'}
                </AlertDescription>
              </Alert>
            )}
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" variant={creating ? 'default' : 'destructive'} loading={set.isPending}>
              {creating ? 'Create consumer' : 'Replace token'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
