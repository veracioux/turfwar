import { describe, expect, it } from 'bun:test';
import { pillSvg, statusPillSvg, textWidth } from '../src/drawing.js';

describe('statusPillSvg', () => {
  it('draws the same picture every time, which is what its file name hashes', () => {
    expect(statusPillSvg('stale', 'dark')).toBe(statusPillSvg('stale', 'dark'));
    expect(statusPillSvg('stale', 'light')).toContain('>Stale</text>');
  });
});

describe('pills', () => {
  it('fit their words, held to the estimate', () => {
    const short = pillSvg('Stale', 'warn', 'stale', 'light');
    const long = pillSvg('needs review from @acme/security (1 of 2)', 'neutral', 'needs-review', 'light');
    const width = (svg: string) => Number(svg.match(/ width="(\d+(?:\.\d+)?)"/)?.[1]);
    expect(width(long)).toBeGreaterThan(width(short) + 150);
    expect(long).toContain(`textLength="${Math.ceil(textWidth('needs review from @acme/security (1 of 2)', 12, { bold: true }))}"`);
  });
});
