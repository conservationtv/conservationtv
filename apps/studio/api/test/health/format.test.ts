import { formatMetric } from '@conservationtv/reports';
import { describe, expect, it } from 'vitest';

describe('formatMetric', () => {
  it('writes a share to a tenth of a percent, and how much of the time a boolean held in whole percent', () => {
    expect(formatMetric(0.024, 'share', 'en')).toBe('2.4%');
    expect(formatMetric(0.05, 'share', 'en')).toBe('5%');
    expect(formatMetric(0.999, 'boolean', 'en')).toBe('100%');
    expect(formatMetric(0.624, 'boolean', 'en')).toBe('62%');
  });
});
