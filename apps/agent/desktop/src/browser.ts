import type { InvokeArgs } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';

// Development only, outside Tauri: the window in a browser, under Vite's live reload, on the real agent. What it asks
// the app over IPC is asked of the development server instead (apps/agent/dev, which `pnpm dev` runs), over HTTP
// through Vite. That server restarts whenever the agent's Rust changes: the window waits for it and goes on.

/** How long to wait before asking a server that isn't there again. */
const RETRY_MS = 300;

/** How long the server may be silent, which says it is there every half second, before it is taken to have gone. */
const SILENCE_MS = 1500;

/** What the server says as it happens. */
type Told = Changed | Open | Here;

interface Changed {
  type: 'changed';
}

interface Here {
  type: 'here';
}

/** A page to open, as the app opens it in the person's browser. */
interface Open {
  type: 'open';
  url: string;
}

const pause = () => new Promise(resolve => setTimeout(resolve, RETRY_MS));

/** The app's view, once the server answers. */
const view = async () => {
  for (;;) {
    const response = await fetch('/api/view').catch(() => null);
    if (response?.ok) return response.json();
    await pause();
  }
};

/** Runs one of the app's commands, saying what failed as the app's own dialogs do. */
const run = async (command: string, args: InvokeArgs | undefined) => {
  const response = await fetch(`/api/commands/${command}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {})
  });
  if (!response.ok) alert((await response.text()) || 'The agent is restarting: try again in a moment');
};

/** Opens a page beside this one, or in its place where the browser blocks that. */
const open = (url: string) => {
  if (window.open(url) === null) location.assign(url);
};

/**
 * Follows the server, and again each time it comes back. EventSource can't be left to: it gives up when Vite answers
 * that the server isn't there, and isn't told when the server goes, as Vite keeps the connection open.
 */
const follow = () => {
  const events = new EventSource('/api/events');
  const again = () => {
    clearTimeout(silence);
    events.close();
    setTimeout(follow, RETRY_MS);
  };
  let silence = setTimeout(again, SILENCE_MS);
  // It may have changed while it wasn't followed.
  events.onopen = () => void emit('changed');
  events.onmessage = (message: MessageEvent<string>) => {
    clearTimeout(silence);
    silence = setTimeout(again, SILENCE_MS);
    // SAFETY: the development server's `Told` (apps/agent/dev/src/main.rs) is all it sends.
    const told = JSON.parse(message.data) as Told;
    if (told.type === 'open') open(told.url);
    else if (told.type === 'changed') void emit('changed');
  };
  events.onerror = again;
};

export const install = () => {
  mockWindows('main');
  mockIPC((command, args) => (command === 'view' ? view() : run(command, args)), { shouldMockEvents: true });
  follow();
};
