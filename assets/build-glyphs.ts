/**
 * Draws turfwar's static images: the status glyphs, the status pills (light and dark), the
 * merge glyph and a file icon. `bun assets/build-glyphs.ts` writes them to assets/glyphs/, SVG and
 * a 3x PNG of each. The drawing itself lives in src/drawing.ts, shared with the generated images.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type IconKind, type StatusKind, icon, statusPillSvg } from '../src/drawing.js';

/** One colour that reads on both themes, for the small marks inside text and tables. */
const glyph = (kind: IconKind, color: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${icon(kind, color)}</svg>\n`;

const GREEN = '#2ea043';
const AMBER = '#d29922';

/** GitHub's merged purple, in the shade that reads on both themes; lucide's git-merge. */
const MERGED = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#8957e5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>\n`;

const FILE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#8b949e" stroke-width="1.4" stroke-linejoin="round"><path d="M4 1.5h5.5l3 3v10h-8.5z"/><path d="M9.5 1.5v3h3"/></svg>\n`;

const files: Record<string, string> = {
  'approved.svg': glyph('approved', GREEN),
  // One owner group's approval: the approved thumb in outline, leaving the solid one to mean
  // "every group approved".
  'group-approved.svg': glyph('partly-approved', GREEN),
  'partly-approved.svg': glyph('partly-approved', AMBER),
  'stale.svg': glyph('stale', AMBER),
  'needs-review.svg': glyph('needs-review', AMBER),
  'merged.svg': MERGED,
  'file.svg': FILE_ICON,
};
const PILL_FILE: Record<StatusKind, string> = { ok: 'approved', part: 'partly-approved', stale: 'stale', wait: 'needs-review' };
for (const [kind, name] of Object.entries(PILL_FILE) as [StatusKind, string][])
  for (const theme of ['light', 'dark'] as const) files[`pill-${name}-${theme}.svg`] = statusPillSvg(kind, theme);

const out = join(import.meta.dir, 'glyphs');
mkdirSync(out, { recursive: true });
for (const [name, svg] of Object.entries(files)) {
  writeFileSync(join(out, name), svg);
  const result = spawnSync('rsvg-convert', ['--zoom', '3', join(out, name), '-o', join(out, name.replace(/\.svg$/, '.png'))]);
  if (result.status !== 0) console.warn(`no PNG for ${name}: is rsvg-convert installed?`);
}
console.log(`wrote ${Object.keys(files).length} images to ${out}`);
