import type { FC, ReactNode } from 'react';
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

import { MutationError } from '@/components/api-error';

// Confirming a change that can't be taken back (removing, revoking), as an alert dialog its button opens. The parts:
//
//   <Confirm open={open} onOpenChange={setOpen}>
//     <ConfirmTrigger>Delete</ConfirmTrigger>
//     <ConfirmContent title="Delete staging?" description="Its token stops working at once.">
//       <ConfirmAction pending={remove.isPending} onConfirm={…}>Delete</ConfirmAction>
//     </ConfirmContent>
//   </Confirm>
//
// The dialog's open state is the caller's, so it can close the dialog once the change has gone through.

export const Confirm = AlertDialog;

export interface ConfirmTriggerProps {
  children: ReactNode;
}

/** The button opening the dialog: a quiet one in a row of actions. */
export const ConfirmTrigger: FC<ConfirmTriggerProps> = ({ children }) => {
  return <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>{children}</AlertDialogTrigger>;
};

export interface ConfirmContentProps {
  title: string;
  description: ReactNode;
  /** The failed attempt, if the last one failed. */
  error: Error | null;
  /** A ConfirmAction. */
  children: ReactNode;
}

export const ConfirmContent: FC<ConfirmContentProps> = ({ title, description, error, children }) => {
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <MutationError error={error} />
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        {children}
      </AlertDialogFooter>
    </AlertDialogContent>
  );
};

export interface ConfirmActionProps {
  pending: boolean;
  onConfirm: () => void;
  children: ReactNode;
}

/** Makes the change. It is destructive: these dialogs are for what can't be taken back. */
export const ConfirmAction: FC<ConfirmActionProps> = ({ pending, onConfirm, children }) => {
  return (
    <AlertDialogAction variant="destructive" loading={pending} onClick={onConfirm}>
      {children}
    </AlertDialogAction>
  );
};
