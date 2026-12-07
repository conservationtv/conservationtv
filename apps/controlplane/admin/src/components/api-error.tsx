import type { FC } from 'react';
import { WarningCircleIcon } from '@phosphor-icons/react';
import { HttpError } from '@conservationtv/controlplane-sdk';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@conservationtv/ui/components/alert';
import { Button } from '@conservationtv/ui/components/button';
import { FieldError } from '@conservationtv/ui/components/field';

function headline(error: Error): string {
  if (!(error instanceof HttpError)) return 'Request failed';
  return error.code === undefined ? `HTTP ${error.status}` : `${error.status} ${error.code}`;
}

export interface ApiErrorProps {
  error: Error;
  onRetry?: () => void;
}

export const ApiError: FC<ApiErrorProps> = ({ error, onRetry }) => {
  return (
    <Alert variant="destructive">
      <WarningCircleIcon />
      <AlertTitle>{headline(error)}</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
      {onRetry && (
        <AlertAction>
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
};

export interface MutationErrorProps {
  error: Error | null;
}

export const MutationError: FC<MutationErrorProps> = ({ error }) => {
  if (!error) return null;
  return (
    <FieldError>
      {headline(error)}: {error.message}
    </FieldError>
  );
};
