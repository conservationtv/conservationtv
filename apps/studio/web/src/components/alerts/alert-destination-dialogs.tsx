import { Suspense, type FC, type ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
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
import { Field, FieldDescription, FieldLabel } from '@conservationtv/ui/components/field';
import { Switch } from '@conservationtv/ui/components/switch';

import { AlertDestinationForm, type AlertDestinationFormProps } from '@/components/alerts/alert-destination-form';
import { alertDestinationInputOf, NEW_ALERT_DESTINATION } from '@/components/alerts/alerts';
import { CopyButton } from '@/components/common/copy-button';
import { FormError } from '@/components/common/form-error';
import { PageLoading } from '@/components/common/page-loading';
import { ALERT_DESTINATION_KINDS } from '@/forms/schemas';
import { useDialog } from '@/hooks/use-dialog';
import { useOrganisationId } from '@/hooks/use-organisation';
import {
  alertDestinationQueryOptions,
  useCreateAlertDestination,
  useDeleteAlertDestination,
  useTestAlertDestination,
  useUpdateAlertDestination,
  type AlertDestination
} from '@/queries/alerts';

/**
 * Adds an alert destination. It is a route's dialog: open from the start, and closing back to the page beneath it,
 * once the destination is made or the dialog is dismissed.
 */
export const AddAlertDestinationDialog: FC = () => {
  const organisationId = useOrganisationId();
  const create = useCreateAlertDestination(organisationId);
  const dialog = useDialog(create, { closeTo: '..' });
  return (
    <Dialog {...dialog.props}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add an alert destination</DialogTitle>
          <DialogDescription>
            It is sent incidents that open from now on, and those already open. Send it a test alert once it’s added.
          </DialogDescription>
        </DialogHeader>
        <Suspense fallback={<PageLoading />}>
          <AlertDestinationForm
            defaultValues={NEW_ALERT_DESTINATION}
            kinds={ALERT_DESTINATION_KINDS}
            onSubmit={destination => dialog.mutate(destination)}
          >
            <FormError error={create.error} />
            <DialogFooter>
              <Button type="submit" loading={create.isPending}>
                Add destination
              </Button>
            </DialogFooter>
          </AlertDestinationForm>
        </Suspense>
      </DialogContent>
    </Dialog>
  );
};

export interface AlertDestinationDialogProps {
  destination: AlertDestination;
}

/**
 * Changes a destination: its name, where it reaches and its networks. Where it reaches is read as it opens, which only
 * administrators may; a webhook's signing secret is shown beside it, for its receiver to check deliveries with.
 */
export const EditAlertDestinationDialog: FC<AlertDestinationDialogProps> = ({ destination }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateAlertDestination(organisationId);
  const dialog = useDialog(update);
  return (
    <Dialog {...dialog.props}>
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>Edit</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="truncate">Change {destination.name}</DialogTitle>
          <DialogDescription>Its kind stays as it was made.</DialogDescription>
        </DialogHeader>
        {/* The dialog's contents are only there while it is open, so the form starts again from what is stored. */}
        <Suspense fallback={<PageLoading />}>
          <EditAlertDestinationForm
            destinationId={destination.id}
            onSubmit={changes => dialog.mutate({ destinationId: destination.id, ...changes })}
          >
            <FormError error={update.error} />
            <DialogFooter>
              <Button type="submit" loading={update.isPending}>
                Save
              </Button>
            </DialogFooter>
          </EditAlertDestinationForm>
        </Suspense>
      </DialogContent>
    </Dialog>
  );
};

interface EditAlertDestinationFormProps {
  destinationId: string;
  onSubmit: AlertDestinationFormProps['onSubmit'];
  children: ReactNode;
}

/** A stored destination's form, from what it is now, and a webhook's signing secret above it. */
const EditAlertDestinationForm: FC<EditAlertDestinationFormProps> = ({ destinationId, onSubmit, children }) => {
  const organisationId = useOrganisationId();
  const destinationQuery = useSuspenseQuery(alertDestinationQueryOptions(organisationId, destinationId));
  const destination = destinationQuery.data;
  const { target } = destination;
  return (
    <>
      {target?.kind === 'webhook' && (
        <Field className="pt-4">
          <FieldLabel>Signing secret</FieldLabel>
          <div className="flex items-center gap-1">
            <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-xs">
              {target.signingSecret}
            </code>
            <CopyButton value={target.signingSecret} label="Copy signing secret" />
          </div>
          <FieldDescription>
            Check each delivery’s <code className="font-mono">webhook-signature</code> header with it, as Standard
            Webhooks libraries do. It stays the same when the URL changes.
          </FieldDescription>
        </Field>
      )}
      <AlertDestinationForm
        defaultValues={alertDestinationInputOf(destination)}
        kinds={[destination.kind]}
        onSubmit={onSubmit}
      >
        {children}
      </AlertDestinationForm>
    </>
  );
};

/** Turns a destination on or off, showing the choice being saved until it is. Off, it is sent nothing. */
export const AlertDestinationSwitch: FC<AlertDestinationDialogProps> = ({ destination }) => {
  const organisationId = useOrganisationId();
  const update = useUpdateAlertDestination(organisationId);
  const checked = update.isPending ? (update.variables.enabled ?? destination.enabled) : destination.enabled;
  return (
    <div className="flex items-center gap-2">
      <FormError error={update.error} />
      <Switch
        aria-label={`Send alerts to ${destination.name}`}
        checked={checked}
        disabled={update.isPending}
        onCheckedChange={enabled => update.mutate({ destinationId: destination.id, enabled })}
      />
    </div>
  );
};

/**
 * Sends a destination a test alert, whether or not it is on, and says how it went: that it was delivered, or why it
 * wasn't.
 */
export const TestAlertDestinationDialog: FC<AlertDestinationDialogProps> = ({ destination }) => {
  const organisationId = useOrganisationId();
  const test = useTestAlertDestination(organisationId);
  const dialog = useDialog(test);
  const result = test.data;
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Test</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="truncate">Test {destination.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {result === undefined
              ? 'It is sent an alert about nothing, now, saying it is a test.'
              : result.delivered
                ? 'Delivered. Check it arrived.'
                : `Not delivered: ${result.error}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={test.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>{result === undefined ? 'Cancel' : 'Close'}</AlertDialogCancel>
          {/* Sent without closing: the dialog stays open to say how it went. */}
          <AlertDialogAction loading={test.isPending} onClick={() => test.mutate(destination.id)}>
            {result === undefined ? 'Send test' : 'Send again'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/** Removes a destination, once confirmed. */
export const DeleteAlertDestinationDialog: FC<AlertDestinationDialogProps> = ({ destination }) => {
  const organisationId = useOrganisationId();
  const remove = useDeleteAlertDestination(organisationId);
  const dialog = useDialog(remove);
  return (
    <AlertDialog {...dialog.props}>
      <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Delete</AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="truncate">Delete {destination.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            It is sent nothing more, not even that incidents it was told of have resolved. To keep it for later, turn it
            off instead.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <FormError error={remove.error} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            loading={remove.isPending}
            onClick={() => dialog.mutate(destination.id)}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
