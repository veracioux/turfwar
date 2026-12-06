import { describe, expect, it } from 'bun:test';
import { ROW_WIDTH, pillSvg, rowSvg, statusPillSvg, textWidth } from '../src/drawing.js';

const row = {
  kind: 'stale',
  owners: ['@acme/payments'],
  fileCount: 2,
  additions: 160,
  deletions: 6,
  who: 'kim approved at HEAD~1, before the latest push',
} as const;

describe('rowSvg', () => {
  it('draws the status pill, owners, the size in green and red, and who reviews right-aligned', () => {
    const svg = rowSvg(row, 'light');
    expect(svg).toContain('>Stale</text>');
    expect(svg).toContain('font-weight="700" fill="#1f2328">@acme/payments</tspan>');
    expect(svg).toContain('fill="#1a7f37">+160</tspan>');
    expect(svg).toContain('fill="#d1242f">−6</tspan>');
    expect(svg).toContain(`<text x="${ROW_WIDTH}" y="16.5" text-anchor="end"`);
    expect(svg).toContain('aria-label="Stale · @acme/payments · 2 files · +160 −6 · kim approved at HEAD~1, before the latest push"');
  });

  it('uses each theme\'s colours', () => {
    expect(rowSvg(row, 'dark')).toContain('fill="#3fb950">+160</tspan>');
    expect(rowSvg(row, 'dark')).not.toContain('#1a7f37');
  });

  it('moves who reviews to a second line rather than letting it meet the left side', () => {
    const long = { ...row, who: 'needs review from a very long list of people who could all approve this group in one go' };
    expect(rowSvg(row, 'light')).toContain('height="24"');
    expect(rowSvg(long, 'light')).toContain('height="44"');
  });

  it('escapes what it draws', () => {
    expect(rowSvg({ ...row, who: 'a <b> & "c"' }, 'light')).toContain('a &lt;b&gt; &amp; &quot;c&quot;');
  });

  it('draws the same picture every time, which is what its file name hashes', () => {
    expect(rowSvg(row, 'light')).toBe(rowSvg(row, 'light'));
    expect(statusPillSvg('stale', 'dark')).toBe(statusPillSvg('stale', 'dark'));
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
