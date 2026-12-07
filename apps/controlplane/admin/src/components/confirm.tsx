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

export const Confirm = AlertDialog;

export interface ConfirmTriggerProps {
  children: ReactNode;
}

export const ConfirmTrigger: FC<ConfirmTriggerProps> = ({ children }) => {
  return <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>{children}</AlertDialogTrigger>;
};

export interface ConfirmContentProps {
  title: string;
  description: ReactNode;
  error: Error | null;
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

export const ConfirmAction: FC<ConfirmActionProps> = ({ pending, onConfirm, children }) => {
  return (
    <AlertDialogAction variant="destructive" loading={pending} onClick={onConfirm}>
      {children}
    </AlertDialogAction>
  );
};
