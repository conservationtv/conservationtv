import { useState, type FC, type ReactNode } from 'react';
import { EyeIcon, EyeSlashIcon } from '@phosphor-icons/react';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import { BrandName } from '@conservationtv/ui/brand/brand-lockup';
import { BrushedBrandMark } from '@conservationtv/ui/brand/brushed-brand-mark';
import { CopyButton } from '@conservationtv/ui/common/copy-button';
import { Button, type ButtonProps } from '@conservationtv/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@conservationtv/ui/components/native-select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';
import {
  useView,
  type AgentView,
  type ChooseView,
  type CodeView,
  type Obs,
  type SignedOutView,
  type Status,
  type View,
  type WorkingView
} from './view.ts';

// The window: the logo and wordmark, one line and one button, on every screen, on the studio's canvas. What it shows is
// the app's view (view.ts); everything else is in the app's menu. It is dragged by its background: the canvas, the
// logo and the lines let the drag through to it.

export const App: FC = () => {
  const view = useView();
  return (
    <main
      data-tauri-drag-region
      className="relative isolate flex h-dvh cursor-default flex-col items-center justify-center gap-6 overflow-hidden bg-linear-to-b from-custom-canvas-top to-custom-canvas-bottom p-6 text-center select-none"
    >
      <Canvas />
      <div className="pointer-events-none flex flex-col items-center gap-1">
        <BrushedBrandMark />
        <BrandName className="text-2xl" />
      </div>
      {view !== null && <Screen view={view} />}
    </main>
  );
};

/** The canvas's light and its grain, as behind the studio's rail. */
const Canvas: FC = () => (
  <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
    <div className="canvas-light" />
    <div className="canvas-light-corner" />
    <div className="canvas-grain absolute inset-0" />
  </div>
);

interface ScreenProps {
  view: View;
}

const Screen: FC<ScreenProps> = ({ view }) => {
  switch (view.screen) {
    case 'signedOut':
      return <SignedOut view={view} />;
    case 'code':
      return <Code view={view} />;
    case 'working':
      return <Working view={view} />;
    case 'choose':
      // A new choice (the network after the organisation) starts from its own first option.
      return <Choose key={view.prompt} view={view} />;
    case 'agent':
      return <Agent view={view} />;
  }
};

interface SignedOutProps {
  view: SignedOutView;
}

const SignedOut: FC<SignedOutProps> = ({ view }) => (
  <>
    {view.error !== null && <Line className="text-destructive">{view.error}</Line>}
    <Actions environment={view.environment}>
      <CommandButton command="sign_in">Log in</CommandButton>
    </Actions>
  </>
);

interface CodeProps {
  view: CodeView;
}

const Code: FC<CodeProps> = ({ view }) => (
  <>
    <Line>
      Confirm{' '}
      <span className="pointer-events-auto font-semibold tracking-widest text-foreground select-text">{view.code}</span>{' '}
      in your browser
    </Line>
    <Actions environment={view.environment}>
      <CommandButton command="cancel_sign_in">Cancel</CommandButton>
    </Actions>
  </>
);

interface WorkingProps {
  view: WorkingView;
}

const Working: FC<WorkingProps> = ({ view }) => (
  <>
    <Line>{view.text}</Line>
    <Actions>
      <CommandButton command="cancel_sign_in">Cancel</CommandButton>
    </Actions>
  </>
);

interface ChooseProps {
  view: ChooseView;
}

const Choose: FC<ChooseProps> = ({ view }) => {
  const [id, setId] = useState(view.options[0]?.id ?? '');
  return (
    <>
      <div className="flex w-full flex-col items-center gap-2">
        <Line>{view.prompt}</Line>
        <NativeSelect
          className="max-w-full"
          aria-label={view.prompt}
          value={id}
          onChange={event => setId(event.target.value)}
        >
          {view.options.map(option => (
            <NativeSelectOption key={option.id} value={option.id}>
              {option.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <Actions>
        <CommandButton command="choose" args={{ id }}>
          Continue
        </CommandButton>
      </Actions>
    </>
  );
};

interface AgentProps {
  view: AgentView;
}

const Agent: FC<AgentProps> = ({ view }) => (
  <>
    <div className="flex w-full flex-col items-center gap-1">
      <p className="pointer-events-none max-w-full truncate text-xs text-muted-foreground">{view.name}</p>
      <AgentStatus status={view.status} detail={view.detail} />
      {view.obs !== null && <ObsSettings obs={view.obs} />}
    </div>
    <Actions>
      <CommandButton command="open_studio">Open in the studio</CommandButton>
      <ServiceToggle service={view.service} />
    </Actions>
  </>
);

interface ServiceToggleProps {
  service: boolean;
}

/** Run the agent as a service, from login until stopped whether or not the app is open, or stop doing so. */
const ServiceToggle: FC<ServiceToggleProps> = ({ service }) => (
  <Tooltip>
    <TooltipTrigger
      render={
        <CommandButton command={service ? 'stop_service' : 'run_as_service'} variant="ghost" size="sm">
          {service ? 'Stop running in the background' : 'Always run in the background'}
        </CommandButton>
      }
    />
    <TooltipContent className="max-w-64">
      {service
        ? 'The connector runs from login, whether or not this app is open. Stop it to run the connector only while the app is open.'
        : 'Keep the connector running from login, whether or not this app is open, until this is turned off.'}
    </TooltipContent>
  </Tooltip>
);

const STATUS_LABELS = {
  running: 'Running',
  idle: 'Idle',
  failing: 'Failing',
  loading: 'Loading'
} satisfies Record<Status, string>;

const STATUS_DOTS = {
  running: 'bg-[oklch(0.72_0.17_150)]',
  idle: 'bg-muted-foreground',
  failing: 'bg-destructive',
  loading: 'bg-[oklch(0.8_0.15_80)] animate-pulse'
} satisfies Record<Status, string>;

interface AgentStatusProps {
  status: Status;
  /** The first error, when failing: the status's tooltip. */
  detail: string | null;
}

const AgentStatus: FC<AgentStatusProps> = ({ status, detail }) => {
  const label = (
    <p className="inline-flex items-center gap-1.5 text-base font-semibold">
      <span aria-hidden className={cn('size-2 rounded-full', STATUS_DOTS[status])} />
      {STATUS_LABELS[status]}
    </p>
  );
  if (detail === null) return <div className="pointer-events-none">{label}</div>;
  return (
    <Tooltip>
      <TooltipTrigger render={label} />
      <TooltipContent className="max-w-72">{detail}</TooltipContent>
    </Tooltip>
  );
};

interface ObsSettingsProps {
  obs: Obs;
}

/** The port and password to set OBS's WebSocket server to, each to copy; the password hidden until shown. */
const ObsSettings: FC<ObsSettingsProps> = ({ obs }) => {
  const [shown, setShown] = useState(false);
  const port = String(obs.port);
  return (
    <section className="mt-4 flex w-full flex-col gap-1.5 text-left">
      <p className="pointer-events-none text-xs font-semibold">OBS WebSocket</p>
      <Field label="Port" value={port}>
        <CopyButton value={port} label="Copy port" />
      </Field>
      <Field label="Password" value={shown ? obs.password : '•'.repeat(obs.password.length)}>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={shown ? 'Hide password' : 'Show password'}
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeSlashIcon /> : <EyeIcon />}
        </Button>
        <CopyButton value={obs.password} label="Copy password" />
      </Field>
      <Line className="mt-0.5 text-left text-xs">
        In OBS: Tools → WebSocket Server Settings → Enable, then set this port and password.
      </Line>
    </section>
  );
};

interface FieldProps {
  label: string;
  value: string;
  /** Its buttons. */
  children: ReactNode;
}

const Field: FC<FieldProps> = ({ label, value, children }) => (
  <div className="flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background/60 pr-1.5 pl-2.5 text-xs dark:bg-input/30">
    <span className="w-16 shrink-0 text-muted-foreground">{label}</span>
    <code className="min-w-0 flex-1 truncate font-mono select-text">{value}</code>
    {children}
  </div>
);

interface LineProps {
  className?: string;
  children: ReactNode;
}

/** A screen's one line of text. */
const Line: FC<LineProps> = ({ className, children }) => (
  <p className={cn('pointer-events-none text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]', className)}>
    {children}
  </p>
);

interface ActionsProps {
  /** The environment, named under the button when it isn't prod. */
  environment?: string | null;
  children: ReactNode;
}

const Actions: FC<ActionsProps> = ({ environment, children }) => (
  <div className="flex flex-col items-center gap-2">
    {children}
    {environment ? <p className="pointer-events-none text-xs text-muted-foreground">{environment}</p> : null}
  </div>
);

interface CommandButtonProps extends Omit<ButtonProps, 'onClick' | 'loading'> {
  /** The app's command it runs. */
  command: string;
  args?: InvokeArgs;
}

/** A button running one of the app's commands, busy until it settles. */
const CommandButton: FC<CommandButtonProps> = ({
  command,
  args,
  variant = 'outline',
  size = 'lg',
  className,
  ...props
}) => {
  const [running, setRunning] = useState(false);
  const run = async () => {
    setRunning(true);
    try {
      await invoke(command, args);
    } finally {
      setRunning(false);
    }
  };
  return (
    <Button
      {...props}
      variant={variant}
      size={size}
      className={cn('px-3.5', className)}
      loading={running}
      onClick={() => void run()}
    />
  );
};
