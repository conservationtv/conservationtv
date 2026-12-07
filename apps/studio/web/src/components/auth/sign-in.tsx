import type { FC } from 'react';
import { useSelector, useStore } from '@xstate/store-react';

import { CodeStep } from '@/components/auth/code-step';
import { EmailStep } from '@/components/auth/email-step';
import { RememberDevice } from '@/components/auth/remember-device';
import { Start } from '@/components/auth/start';
import { PanelHeader } from '@/components/common/panel';
import { Step, Steps } from '@/components/common/steps';
import { SignInStoreContext, signInStoreConfig, useSignInStore } from '@/stores/sign-in';

export interface SignInProps {
  title?: string;
}

export const SignIn: FC<SignInProps> = ({ title = 'Sign in to conservation.tv' }) => {
  const store = useStore(signInStoreConfig);
  return (
    <SignInStoreContext value={store}>
      <SignInFlow title={title} />
    </SignInStoreContext>
  );
};

interface SignInFlowProps {
  title: string;
}

const SignInFlow: FC<SignInFlowProps> = ({ title }) => {
  const step = useSelector(useSignInStore(), snapshot => snapshot.context.step);
  return (
    <Steps active={step}>
      <Step value={['start', 'email', 'code']}>
        <PanelHeader title={title} />
        <Steps active={step}>
          <Step value="start">
            <Start />
          </Step>
          <Step value="email">
            <EmailStep />
          </Step>
          <Step value="code">
            <CodeStep />
          </Step>
        </Steps>
      </Step>
      <Step value="remember">
        <RememberDevice />
      </Step>
    </Steps>
  );
};
