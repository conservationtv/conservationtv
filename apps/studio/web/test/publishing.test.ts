import { describe, expect, it } from 'vitest';
import { lazyLink } from '../src/lib/publishing.ts';

// Going live dials a standby link to a second relay whenever a credential names one: at the start, or on a later
// renewal of a session whose first credential named none.

/** What a lazily opened link was asked to do. */
interface Recorded {
  opened: string[];
  moved: string[];
}

/** A link opener that records what it opens and where each open link is moved. */
function recorder() {
  const recorded: Recorded = { opened: [], moved: [] };
  const standBy = lazyLink({
    open: url => {
      recorded.opened.push(url.href);
      return url.href;
    },
    follow: opened => url => recorded.moved.push(`${opened} -> ${url.href}`)
  });
  return { recorded, standBy };
}

describe("going live's standby link", () => {
  it('opens no link while no credential names another relay', () => {
    const { recorded, standBy } = recorder();
    standBy(undefined);
    standBy(undefined);
    expect(recorded).toEqual({ opened: [], moved: [] });
  });

  it('opens once a renewal first names another relay, then moves as later renewals name others', () => {
    const { recorded, standBy } = recorder();
    standBy(undefined);
    standBy(new URL('https://ams.example/d1'));
    standBy(new URL('https://ams.example/d1'));
    standBy(new URL('https://nyc.example/d1'));
    standBy(undefined);
    expect(recorded.opened).toEqual(['https://ams.example/d1']);
    expect(recorded.moved).toEqual([
      'https://ams.example/d1 -> https://ams.example/d1',
      'https://ams.example/d1 -> https://nyc.example/d1'
    ]);
  });
});
