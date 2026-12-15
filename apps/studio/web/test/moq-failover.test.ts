import { describe, expect, it } from 'vitest';
import {
  combinedConnectionStatus,
  desiredStandbyUrl,
  nextRelay,
  relayCandidates,
  RETRY_STOPPED_CAP_MS,
  RETRY_STOPPED_MS,
  retryBackoffMs
} from '../src/components/streams/moq-failover.ts';

describe('relayCandidates', () => {
  it('places the primary url first and deduplicates fallbacks', () => {
    expect(relayCandidates('https://a/r', ['https://b/r', 'https://a/r', 'https://c/r', 'https://b/r'])).toEqual([
      'https://a/r',
      'https://b/r',
      'https://c/r'
    ]);
  });

  it('returns only the primary when fallbacks are absent', () => {
    expect(relayCandidates('https://a/r')).toEqual(['https://a/r']);
  });
});

describe('nextRelay', () => {
  it('rotates round candidates while skipping the avoided relay', () => {
    const relays = ['https://a/r', 'https://b/r', 'https://c/r'];
    expect(nextRelay(relays, 'https://a/r', 'https://b/r')).toBe('https://c/r');
    expect(nextRelay(relays, 'https://c/r', 'https://b/r')).toBe('https://a/r');
  });

  it('returns undefined when only current and avoided relays exist', () => {
    expect(nextRelay(['https://a/r', 'https://b/r'], 'https://a/r', 'https://b/r')).toBeUndefined();
    expect(nextRelay(['https://a/r'], 'https://a/r')).toBeUndefined();
  });
});

describe('desiredStandbyUrl', () => {
  it('picks the first fallback distinct from primary', () => {
    expect(
      desiredStandbyUrl({
        candidates: ['https://a/r', 'https://b/r'],
        primaryUrl: 'https://a/r',
        primaryStatus: 'connected',
        standbyUrl: undefined
      })
    ).toBe('https://b/r');
  });

  it('returns undefined with a single relay', () => {
    expect(
      desiredStandbyUrl({
        candidates: ['https://a/r'],
        primaryUrl: 'https://a/r',
        primaryStatus: 'connected',
        standbyUrl: undefined
      })
    ).toBeUndefined();
  });

  it('holds standby on the new primary url until primary connects during a drain handover', () => {
    expect(
      desiredStandbyUrl({
        candidates: ['https://b/r', 'https://a/r'],
        primaryUrl: 'https://b/r',
        primaryStatus: 'connecting',
        standbyUrl: 'https://b/r'
      })
    ).toBe('https://b/r');

    expect(
      desiredStandbyUrl({
        candidates: ['https://b/r', 'https://a/r'],
        primaryUrl: 'https://b/r',
        primaryStatus: 'connected',
        standbyUrl: 'https://b/r'
      })
    ).toBe('https://a/r');
  });

  it('keeps an existing distinct standby that is still in candidates', () => {
    expect(
      desiredStandbyUrl({
        candidates: ['https://a/r', 'https://b/r', 'https://c/r'],
        primaryUrl: 'https://a/r',
        primaryStatus: 'connected',
        standbyUrl: 'https://c/r'
      })
    ).toBe('https://c/r');
  });
});

describe('combinedConnectionStatus', () => {
  it('stays connected while either primary or an enabled standby is connected', () => {
    expect(combinedConnectionStatus('disconnected', 'connected', true)).toBe('connected');
    expect(combinedConnectionStatus('connected', 'disconnected', true)).toBe('connected');
    expect(combinedConnectionStatus('disconnected', 'connected', false)).toBe('disconnected');
  });

  it('reports connecting when neither is connected but one is connecting', () => {
    expect(combinedConnectionStatus('disconnected', 'connecting', true)).toBe('connecting');
    expect(combinedConnectionStatus('connecting', 'disconnected', false)).toBe('connecting');
    expect(combinedConnectionStatus('disconnected', 'disconnected', true)).toBe('disconnected');
  });
});

describe('retryBackoffMs', () => {
  it('doubles from RETRY_STOPPED_MS and caps at RETRY_STOPPED_CAP_MS', () => {
    expect(retryBackoffMs(1)).toBe(RETRY_STOPPED_MS);
    expect(retryBackoffMs(2)).toBe(RETRY_STOPPED_MS * 2);
    expect(retryBackoffMs(3)).toBe(RETRY_STOPPED_MS * 4);
    expect(retryBackoffMs(4)).toBe(RETRY_STOPPED_CAP_MS);
    expect(retryBackoffMs(10)).toBe(RETRY_STOPPED_CAP_MS);
  });
});
