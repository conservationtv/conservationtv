import type { Page } from 'playwright';

// Stands in for Tauri in the desktop agent's and simulator's windows, so each runs in a plain browser with the film
// deciding what its app says. Runs in the page before its scripts; the film sets the view with `filmSetView`.

/** What passes between a window and its app: JSON. */
export type Json = string | number | boolean | null | undefined | Json[] | JsonFields;
export interface JsonFields {
  [field: string]: Json;
}

interface TauriEvent {
  event: string;
  id: number;
  payload: null;
}

interface Listener {
  event: string;
  handler: number;
}

interface InvokeArgs extends JsonFields {
  event?: string;
  handler?: number;
  eventId?: number;
}

declare global {
  /** Shows the window another view, as its app saying it had changed would. */
  var filmSetView: (view: Json) => void;
  /** Answers the window's commands; null for those it doesn't know. */
  var filmInvoke: ((command: string, args: JsonFields) => Promise<Json>) | undefined;
  /** Answers the command a film is keeping waiting. */
  var filmAnswer: ((value: Json) => void) | undefined;
}

export function installTauri(initial: Json) {
  let view = initial;
  let next = 1;
  const callbacks = new Map<number, (event: TauriEvent) => void>();
  const listeners = new Map<number, Listener>();
  globalThis.filmSetView = changed => {
    view = changed;
    for (const [id, listener] of listeners)
      if (listener.event === 'changed') callbacks.get(listener.handler)?.({ event: 'changed', id, payload: null });
  };
  /** The commands Tauri itself answers, and `view`, which both apps draw their windows from; the rest are the film's. */
  const invoke = async (command: string, args: InvokeArgs): Promise<Json> => {
    if (command === 'view') return structuredClone(view);
    if (command === 'plugin:event|listen') {
      const id = next++;
      listeners.set(id, { event: args.event!, handler: args.handler! });
      return id;
    }
    if (command === 'plugin:event|unlisten') {
      listeners.delete(args.eventId!);
      return null;
    }
    return (await globalThis.filmInvoke?.(command, args)) ?? null;
  };
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
      convertFileSrc: (path: string) => path,
      transformCallback: (callback: (event: TauriEvent) => void) => {
        const id = next++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_event: string, id: number) => listeners.delete(id) }
  });
}

/** Shows the window another view, and gives it a moment to draw it. */
export async function setView(page: Page, view: Json) {
  // As text, as Playwright's types can't follow JSON as deep as it may go.
  await page.evaluate(next => globalThis.filmSetView(JSON.parse(next)), JSON.stringify(view));
  await page.waitForTimeout(60);
}
