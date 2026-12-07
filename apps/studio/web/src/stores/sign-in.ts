import { createContext, useContext } from 'react';
import type { StoreFromStoreConfig } from '@xstate/store';

export type SignInStep = 'start' | 'email' | 'code' | 'remember';

interface SignInContext {
  step: SignInStep;
  email: string;
}

interface ShowEmailFormEvent {
  prefill?: string;
}

interface CodeSentEvent {
  email: string;
}

const initialContext: SignInContext = { step: 'start', email: '' };

export const signInStoreConfig = {
  context: initialContext,
  on: {
    showEmailForm: (_context: SignInContext, event: ShowEmailFormEvent): SignInContext => ({
      step: 'email',
      email: event.prefill ?? ''
    }),
    codeSent: (_context: SignInContext, event: CodeSentEvent): SignInContext => ({ step: 'code', email: event.email }),
    offerPasskey: (context: SignInContext): SignInContext => ({ ...context, step: 'remember' })
  }
};

export type SignInStore = StoreFromStoreConfig<typeof signInStoreConfig>;

export const SignInStoreContext = createContext<SignInStore | null>(null);

export function useSignInStore(): SignInStore {
  const store = useContext(SignInStoreContext);
  if (!store) throw new Error('useSignInStore must be used inside SignIn');
  return store;
}
