import { chatName, type CameraPosition } from '@conservationtv/cameras';
import type { CameraState } from '../cameras/states.ts';

export interface NamedPreset {
  name: string;
  position: CameraPosition;
}

/** A camera, as chat finds it: by its name or an alias, with the presets it can be pointed at. */
export interface NamedCamera {
  id: string;
  name: string;
  aliases: string[];
  state: CameraState;
  presets: NamedPreset[];
}

/** Words that mean nothing it can do: what to say about them. */
export interface Unresolved {
  ok: false;
  reply: string;
}

export const unresolved = (reply: string): Unresolved => ({ ok: false, reply });

/** Of `candidates`, those called `word` in chat: by any of the names each answers to, compared as `chatName` does. */
export function calledIn<Candidate>(
  candidates: readonly Candidate[],
  word: string,
  namesOf: (candidate: Candidate) => readonly string[]
): Candidate[] {
  const wanted = chatName(word);
  if (wanted === '') return [];
  return candidates.filter(candidate => namesOf(candidate).some(name => chatName(name) === wanted));
}

/** The one of `called` (`calledIn`), or what to say when there is none, or more than one: each is a `noun`. */
export function onlyOne<Candidate>(called: readonly Candidate[], noun: string): Candidate | Unresolved {
  if (called.length > 1) return unresolved(`More than one ${noun} has that name.`);
  return called[0] ?? unresolved(`There is no ${noun} by that name.`);
}

/** The names a camera answers to in chat: its name and its aliases. */
export function cameraNames(camera: Pick<NamedCamera, 'name' | 'aliases'>): string[] {
  return [camera.name, ...camera.aliases];
}
