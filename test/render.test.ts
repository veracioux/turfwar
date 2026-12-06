import { describe, expect, it } from 'bun:test';
import { DEFAULT_CONFIG } from '../src/config.js';
import { type MapState, differsMeaningfully, glyph, readState, spliceMap } from '../src/render.js';

const block = (marker: string) => `<!-- turfwar:start -->\n${marker} <sub>head \`abc\` · last updated 2026-12-06 12:00 UTC</sub>\n<!-- turfwar:end -->`;

describe('spliceMap', () => {
  it('appends to the author text, keeping it byte for byte', () => {
    const author = 'Fixes the thing.\n\n- [ ] tested  \n';
    expect(spliceMap(author, block('A'))).toBe(`Fixes the thing.\n\n- [ ] tested\n\n${block('A')}`);
  });
  it('replaces an earlier map in place, wherever the author moved it', () => {
    const body = `Intro\n\n${block('old')}\n\nOutro written after`;
    expect(spliceMap(body, block('new'))).toBe(`Intro\n\n${block('new')}\n\nOutro written after`);
  });
  it('puts a new map at the top or the bottom, and moves one from the other end', () => {
    expect(spliceMap('Intro', block('A'), 'top')).toBe(`${block('A')}\n\nIntro`);
    expect(spliceMap('Intro', block('A'), 'bottom')).toBe(`Intro\n\n${block('A')}`);
    expect(spliceMap(`Intro\n\n${block('old')}`, block('new'), 'top')).toBe(`${block('new')}\n\nIntro`);
    expect(spliceMap(`${block('old')}\n\nIntro`, block('new'), 'bottom')).toBe(`Intro\n\n${block('new')}`);
    expect(spliceMap(`${block('old')}\n\nIntro`, block('new'), 'top')).toBe(`${block('new')}\n\nIntro`);
  });
  it('is the whole body when there was none', () => {
    expect(spliceMap(null, block('A'))).toBe(block('A'));
    expect(spliceMap('  \n', block('A'))).toBe(block('A'));
  });
  it('takes the block literally, even with $ in it', () => {
    expect(spliceMap(block('old'), block('cost $1 and $&'))).toBe(block('cost $1 and $&'));
  });
});

describe('state', () => {
  it('round-trips through the description, even with a double dash in a key', () => {
    const state: MapState = { v: 1, head: 'abc', stack: [1, 2], statuses: { '@org/a--b': { kind: 'ok', have: 1, need: 1 } } };
    const json = JSON.stringify(state).replace(/--/g, '-\\u002d');
    const body = `x\n<!-- turfwar:start -->\n<!-- turfwar:state ${json} -->\n<!-- turfwar:end -->`;
    expect(body.slice(body.indexOf('turfwar:state'))).not.toContain('a--b');
    expect(readState(body)).toEqual(state);
  });
  it('ignores a state outside the map, or one that is not ours', () => {
    expect(readState('<!-- turfwar:state {"v":1,"head":"a","stack":[],"statuses":{}} -->')).toBeNull();
    expect(readState('<!-- turfwar:start --><!-- turfwar:state {"v":2} --><!-- turfwar:end -->')).toBeNull();
    expect(readState(null)).toBeNull();
  });
});

describe('differsMeaningfully', () => {
  it('ignores the timestamp and nothing else', () => {
    const later = block('A').replace('12:00', '13:45');
    expect(differsMeaningfully(block('A'), later)).toBe(false);
    expect(differsMeaningfully(block('A'), block('B'))).toBe(true);
    expect(differsMeaningfully(null, block('A'))).toBe(true);
  });
});

describe('glyph', () => {
  it('is the emoji, or an image with alt text for a URL', () => {
    expect(glyph(DEFAULT_CONFIG, 'ok')).toBe('🟢');
    const config = { ...DEFAULT_CONFIG, glyphs: { ...DEFAULT_CONFIG.glyphs, stale: 'https://example.com/stale.png' } };
    expect(glyph(config, 'stale')).toBe('<img src="https://example.com/stale.png" alt="Stale" height="16" align="absmiddle">');
  });
});

describe('images from the action repository', () => {
  it('a published action points its pills, glyphs and file icon at its own assets, which no config changes', async () => {
    const { assetBaseUrl } = await import('../src/main.js');
    const { defaultConfig, parseConfig } = await import('../src/config.js');
    const base = assetBaseUrl({ GITHUB_ACTION_REPOSITORY: 'acme/turfwar', GITHUB_ACTION_REF: 'v1' });
    expect(base).toBe('https://raw.githubusercontent.com/acme/turfwar/v1/assets/glyphs');
    expect(assetBaseUrl({ GITHUB_ACTION_REPOSITORY: '', GITHUB_ACTION_REF: '' })).toBeNull();
    const config = parseConfig('notes: false\n', defaultConfig(base)).config;
    expect(config.pills.stale).toEqual({ light: `${base}/pill-stale-light.svg`, dark: `${base}/pill-stale-dark.svg` });
    expect(config.glyphs.ok).toBe(`${base}/approved.svg`);
    expect(config.notes).toBe(false);
    const { config: unchanged, warnings } = parseConfig('glyphs:\n  approved: ✅\n', defaultConfig(base));
    expect(unchanged.glyphs.ok).toBe(`${base}/approved.svg`);
    expect(warnings).toEqual(['unknown config key glyphs']);
  });
});
