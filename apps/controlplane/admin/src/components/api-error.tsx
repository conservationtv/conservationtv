import type { FC } from 'react';
import { WarningCircleIcon } from '@phosphor-icons/react';
import { HttpError } from '@conservationtv/controlplane-sdk';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@conservationtv/ui/components/alert';
import { Button } from '@conservationtv/ui/components/button';
import { FieldError } from '@conservationtv/ui/components/field';

/** An API failure's headline: its status and stable code (`409 conflict`), or that the request failed at all. */
function headline(error: Error): string {
  if (!(error instanceof HttpError)) return 'Request failed';
  return error.code === undefined ? `HTTP ${error.status}` : `${error.status} ${error.code}`;
}

export interface ApiErrorProps {
  error: Error;
  /** Read again, if offered. */
  onRetry?: () => void;
}

/** A failed read, where its data would have been: the API's code and description, and trying again. */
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

/** A failed change, under the form or button that made it: `409 conflict: The token is staging's`. */
export const MutationError: FC<MutationErrorProps> = ({ error }) => {
  if (!error) return null;
  return (
    <FieldError>
      {headline(error)}: {error.message}
    </FieldError>
  );
};
