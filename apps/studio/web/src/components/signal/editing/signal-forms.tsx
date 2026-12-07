import type { FC, ReactNode } from 'react';
import { useStore } from '@xstate/store-react';
import { PlusIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';

import {
  SignalFormsContext,
  signalFormsStoreConfig,
  useOpenSignalForm,
  type SignalTarget
} from '@/components/signal/editing/signal-forms-store';

export interface SignalFormsProps {
  children: ReactNode;
}

export const SignalForms: FC<SignalFormsProps> = ({ children }) => {
  const store = useStore(signalFormsStoreConfig);
  return <SignalFormsContext value={store}>{children}</SignalFormsContext>;
};

export interface SignalAddProps {
  target: SignalTarget;
  children: ReactNode;
}

export const SignalAdd: FC<SignalAddProps> = ({ target, children }) => {
  const open = useOpenSignalForm();
  return (
    <button
      type="button"
      onClick={() => open(target)}
      className="flex h-9 w-full cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border px-3 text-left text-custom-13 text-muted-foreground [&_svg]:size-4"
    >
      <PlusIcon />
      {children}
    </button>
  );
};

export interface SignalTierAddProps {
  target: SignalTarget;
}

export const SignalTierAdd: FC<SignalTierAddProps> = ({ target }) => {
  const open = useOpenSignalForm();
  return (
    <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => open(target)}>
      <PlusIcon />
      Add
    </Button>
  );
};
