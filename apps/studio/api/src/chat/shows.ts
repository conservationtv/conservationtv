import { chatName } from '@conservationtv/cameras';
import { MAX_SLOTS } from '@conservationtv/shows';
import {
  lineupOf,
  type MemberFact,
  normalised,
  positionedOf,
  mayBe,
  swapped,
  type RankChange,
  type ShowFacts,
  type StreamFact
} from '../shows/resolve.ts';
import { calledIn, cameraNames, onlyOne, type NamedCamera, type Unresolved, unresolved } from './resolve.ts';

const MIN_DB = -60;
const MAX_DB = 12;

const ALL = 'all';

/** What a show command changes: ranks in the lineup, the takeover, the lineup's start and the layout, or the mix. */
export type ShowChange = RankChanges | TakeoverChange | SlotsChange | MixChange;

/** Ranks to write into the lineup, normalised first. */
export interface RankChanges {
  kind: 'ranks';
  changes: RankChange[];
}

/** The takeover to set: the stream armed (null for none), and whether it is on air. */
export interface TakeoverChange {
  kind: 'takeover';
  streamId: string | null;
  live: boolean;
}

export interface SlotsChange {
  kind: 'slots';
  slots: number;
}

export interface MixChange {
  kind: 'mix';
  mixes: StreamMixChange[];
  showMuted?: boolean;
}

export interface StreamMixChange {
  streamId: string;
  volumeDb?: number;
  muted?: boolean;
}

/** What a show command means: the change, and what to say in chat once it is made. */
export interface ShowPlan {
  ok: true;
  change: ShowChange;
  reply: string;
}

/** What a show command that changes nothing means: what to say in chat. */
export interface ShowSay {
  ok: true;
  change: null;
  reply: string;
}

/** The word that ends a takeover. */
const OFF = 'off';

const POSITION = /^\d+$/u;

function streamNames(stream: StreamFact, cameras: readonly NamedCamera[]): string[] {
  const camera = cameras.find(candidate => candidate.id === stream.sourceDeviceId);
  const code = stream.code === null ? [] : [stream.code];
  return [...code, stream.name, ...(camera === undefined ? [] : cameraNames(camera))];
}

function streamCalled(facts: ShowFacts, word: string, cameras: readonly NamedCamera[], noun: string) {
  const namesOf = (stream: StreamFact) => streamNames(stream, cameras);
  const inLineup = calledIn(lineupOf(facts), word, namesOf);
  if (inLineup.length > 0) return onlyOne(inLineup, noun);
  return onlyOne(calledIn(facts.streams, word, namesOf), noun);
}

function whyNotInLineup(stream: StreamFact, facts: ShowFacts): string | undefined {
  if (!lineupOf(facts).includes(stream)) return `${stream.name} isn't in the lineup: add it from the show's controls.`;
  return mayBe('swap', stream, facts) ? undefined : `${stream.name} is switched off.`;
}

function lineupStream(facts: ShowFacts, word: string, cameras: readonly NamedCamera[]): StreamFact | Unresolved {
  if (POSITION.test(word)) {
    const stream = positionedOf(facts)[Number(word) - 1];
    return stream ?? unresolved('There is no camera at that position.');
  }
  const stream = streamCalled(facts, word, cameras, 'camera');
  if ('reply' in stream) return stream;
  const why = whyNotInLineup(stream, facts);
  return why === undefined ? stream : unresolved(why);
}

/** What `swap` means with these words, against the show's facts (normalised here, in memory). */
export function planShowSwap(
  show: ShowFacts,
  words: readonly string[],
  cameras: readonly NamedCamera[]
): ShowPlan | Unresolved {
  const facts = normalised(show);
  const [first, second] = words;
  if (first === undefined || second === undefined) return unresolved('Say which two cameras to swap.');
  const a = lineupStream(facts, first, cameras);
  if ('reply' in a) return a;
  const b = lineupStream(facts, second, cameras);
  if ('reply' in b) return b;
  if (a.id === b.id) return unresolved('Those are the same camera.');
  const changes = swapped(facts, { streamId: a.id }, { streamId: b.id }) ?? [];
  return { ok: true, change: { kind: 'ranks', changes }, reply: `Swapped ${a.name} and ${b.name}.` };
}

export function planShowTakeover(
  show: ShowFacts,
  words: readonly string[],
  cameras: readonly NamedCamera[]
): ShowPlan | Unresolved {
  const [word] = words;
  if (word === undefined) return unresolved('Say which stream takes over, or off.');
  if (chatName(word) === OFF) {
    if (show.show.takeoverStreamId === null) return unresolved('Nothing has taken over.');
    return { ok: true, change: { kind: 'takeover', streamId: null, live: false }, reply: 'The takeover is over.' };
  }
  const facts = normalised(show);
  const stream = streamCalled(facts, word, cameras, 'stream');
  if ('reply' in stream) return stream;
  if (!mayBe('takeover', stream, facts)) return unresolved(`${stream.name} is switched off.`);
  return {
    ok: true,
    change: { kind: 'takeover', streamId: stream.id, live: true },
    reply: `${stream.name} has taken over.`
  };
}

export function planSlots(show: ShowFacts, words: readonly string[]): ShowPlan | Unresolved {
  const [word] = words;
  const slots = word !== undefined && POSITION.test(word) ? Number(word) : Number.NaN;
  if (!(slots >= 0 && slots <= MAX_SLOTS)) return unresolved(`Say how many slots, from 0 to ${MAX_SLOTS}.`);
  const noun = slots === 1 ? 'slot' : 'slots';
  if (slots === show.show.slots) return unresolved(`The layout has ${slots} ${noun} already.`);
  return { ok: true, change: { kind: 'slots', slots }, reply: `The layout has ${slots} ${noun}.` };
}

export function planSceneCams(show: ShowFacts): ShowSay {
  const facts = normalised(show);
  const { takeoverStreamId, takeoverLive, slots } = facts.show;
  const takenOver = takeoverLive ? facts.streams.find(stream => stream.id === takeoverStreamId) : undefined;
  if (takenOver !== undefined) return { ok: true, change: null, reply: `${takenOver.name} has taken over.` };
  const onScreen = positionedOf(facts).slice(0, slots);
  const reply =
    onScreen.length === 0
      ? 'Nothing is on screen.'
      : `On screen: ${onScreen.map((stream, index) => `${index + 1} ${stream.name}`).join(', ')}.`;
  return { ok: true, change: null, reply };
}

export function planLiveCams(show: ShowFacts, cameras: readonly NamedCamera[]): ShowPlan | Unresolved {
  return planShowTakeover(show, [OFF], cameras);
}

function mixOf(stream: StreamFact, facts: ShowFacts): Pick<MemberFact, 'volumeDb' | 'muted'> {
  const member = facts.members.find(candidate => candidate.streamId === stream.id);
  return member ?? { volumeDb: 0, muted: false };
}

/** A volume in percent of standard, as a level in decibels, within what the mix takes. */
export function volumeDbOf(percent: number): number {
  if (percent <= 0) return MIN_DB;
  const db = 20 * Math.log10(percent / 100);
  return Math.min(MAX_DB, Math.max(MIN_DB, Math.round(db * 10) / 10));
}

/** A level in decibels, as a volume in percent of standard. */
export function volumePercentOf(volumeDb: number): number {
  return volumeDb <= MIN_DB ? 0 : Math.round(100 * 10 ** (volumeDb / 20));
}

const MAX_PERCENT = volumePercentOf(MAX_DB);

function mixStream(facts: ShowFacts, word: string | undefined, cameras: readonly NamedCamera[]) {
  if (word === undefined) return unresolved('Say which camera, or all.');
  if (POSITION.test(word))
    return positionedOf(facts)[Number(word) - 1] ?? unresolved('There is no camera at that position.');
  return streamCalled(facts, word, cameras, 'camera');
}

export function planMute(
  show: ShowFacts,
  words: readonly string[],
  cameras: readonly NamedCamera[],
  muted: boolean
): ShowPlan | Unresolved {
  const facts = normalised(show);
  const [word] = words;
  const done = muted ? 'Muted' : 'Unmuted';
  if (word !== undefined && chatName(word) === ALL) {
    const mixes = lineupOf(facts).map(stream => ({ streamId: stream.id, muted }));
    const change: MixChange = muted ? { kind: 'mix', mixes } : { kind: 'mix', mixes, showMuted: false };
    return { ok: true, change, reply: `${done} every camera.` };
  }
  const stream = mixStream(facts, word, cameras);
  if ('reply' in stream) return stream;
  return {
    ok: true,
    change: { kind: 'mix', mixes: [{ streamId: stream.id, muted }] },
    reply: `${done} ${stream.name}.`
  };
}

export function planSetVolume(
  show: ShowFacts,
  words: readonly string[],
  cameras: readonly NamedCamera[]
): ShowPlan | Unresolved {
  const facts = normalised(show);
  const [word, volume] = words;
  const stream = mixStream(facts, word, cameras);
  if ('reply' in stream) return stream;
  const percent = volume === undefined || !/^\d+$/u.test(volume) ? Number.NaN : Number(volume);
  if (!(percent >= 0 && percent <= MAX_PERCENT))
    return unresolved(`Say a volume from 0 to ${MAX_PERCENT}: 100 is standard.`);
  const volumeDb = volumeDbOf(percent);
  return {
    ok: true,
    change: { kind: 'mix', mixes: [{ streamId: stream.id, volumeDb }] },
    reply: `${stream.name} is at ${volumePercentOf(volumeDb)}%.`
  };
}

function volumeText(stream: StreamFact, facts: ShowFacts): string {
  const { volumeDb, muted } = mixOf(stream, facts);
  return `${stream.name} ${volumePercentOf(volumeDb)}%${muted ? ' (muted)' : ''}`;
}

/** What `getvolume` says: a stream's volume, or every one's in the lineup with `all` or nothing. */
export function planGetVolume(
  show: ShowFacts,
  words: readonly string[],
  cameras: readonly NamedCamera[]
): ShowSay | Unresolved {
  const facts = normalised(show);
  const [word] = words;
  if (word === undefined || chatName(word) === ALL) {
    const lineup = lineupOf(facts);
    const mute = facts.show.muted ? ' The show is muted.' : '';
    const reply =
      lineup.length === 0
        ? 'Nothing is in the lineup.'
        : `${lineup.map(stream => volumeText(stream, facts)).join(', ')}.${mute}`;
    return { ok: true, change: null, reply };
  }
  const stream = mixStream(facts, word, cameras);
  if ('reply' in stream) return stream;
  return { ok: true, change: null, reply: `${volumeText(stream, facts)}.` };
}

/** What `resetvolume` means: every stream in the lineup back to standard volume, unmuted. */
export function planResetVolume(show: ShowFacts): ShowPlan {
  const facts = normalised(show);
  const mixes = lineupOf(facts).map(stream => ({ streamId: stream.id, volumeDb: 0, muted: false }));
  return { ok: true, change: { kind: 'mix', mixes }, reply: 'Every camera is back to standard volume.' };
}
