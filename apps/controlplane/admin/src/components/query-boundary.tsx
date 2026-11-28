import { Component, Suspense, type FC, type ReactNode } from 'react';
import { useQueryErrorResetBoundary } from '@tanstack/react-query';
import { Spinner } from '@conservationtv/ui/components/spinner';

import { ApiError } from '@/components/api-error';

export interface QueryBoundaryProps {
  children: ReactNode;
}

/**
 * Around the part of a page that reads: a spinner while it loads, and the API's error in its place when the read fails,
 * with a way to read again, so the page's filters and actions stay usable around it.
 */
export const QueryBoundary: FC<QueryBoundaryProps> = ({ children }) => {
  const { reset } = useQueryErrorResetBoundary();
  return (
    <QueryCatch onReset={reset}>
      <Suspense fallback={<Spinner className="m-6 size-5 text-muted-foreground" />}>{children}</Suspense>
    </QueryCatch>
  );
};

interface QueryCatchProps {
  children: ReactNode;
  onReset: () => void;
}

interface QueryCatchState {
  error: Error | undefined;
}

/** React catches a render's failure only in a class component's lifecycle. */
class QueryCatch extends Component<QueryCatchProps, QueryCatchState> {
  override state: QueryCatchState = { error: undefined };

  static getDerivedStateFromError(error: Error): QueryCatchState {
    return { error };
  }

  /** The failed queries are cleared to read again as the part renders, rather than throwing their error at once. */
  retry = () => {
    this.props.onReset();
    this.setState({ error: undefined });
  };

  override render() {
    if (this.state.error) return <ApiError error={this.state.error} onRetry={this.retry} />;
    return this.props.children;
  }
}
