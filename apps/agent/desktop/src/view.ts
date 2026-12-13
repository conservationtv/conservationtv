import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// What the window shows: the app's `view` (src-tauri/src/main.rs), asked for again whenever the app says it `changed`.

/** The agent at a glance (src-tauri/src/runner.rs). */
export type Status = 'running' | 'idle' | 'failing' | 'loading';

/** An organisation or a network, to choose from. */
export interface Choice {
  id: string;
  name: string;
}

/** The port and password to set OBS's WebSocket server to. */
export interface Obs {
  port: number;
  password: string;
}

/** Not set up: "Log in", and why the last attempt failed. */
export interface SignedOutView {
  screen: 'signedOut';
  /** The environment, when it isn't prod. */
  environment: string | null;
  error: string | null;
}

/** The device code to confirm in the browser. */
export interface CodeView {
  screen: 'code';
  code: string;
  environment: string | null;
}

/** A step of setting up under way. */
export interface WorkingView {
  screen: 'working';
  text: string;
}

/** An organisation or a network to choose. */
export interface ChooseView {
  screen: 'choose';
  prompt: string;
  options: Choice[];
}

/** Set up: the agent, and whether it runs as a service. */
export interface AgentView {
  screen: 'agent';
  name: string;
  status: Status;
  /** The first error, when failing. */
  detail: string | null;
  /** What to set OBS's WebSocket server to, while OBS draws an output's programme. */
  obs: Obs | null;
  /** Whether it runs as a service, from login until it is stopped, rather than while the app is open. */
  service: boolean;
}

export type View = SignedOutView | CodeView | WorkingView | ChooseView | AgentView;

/** The app's view, or null until it has first answered. Only the latest answer is shown, whatever order they arrive. */
export const useView = (): View | null => {
  const [view, setView] = useState<View | null>(null);
  useEffect(() => {
    let current = true;
    let asked = 0;
    const refresh = async () => {
      asked += 1;
      const request = asked;
      const next = await invoke<View>('view');
      if (current && request === asked) setView(next);
    };
    const unlisten = listen('changed', () => void refresh());
    void refresh();
    return () => {
      current = false;
      void unlisten.then(stop => stop());
    };
  }, []);
  return view;
};
