/**
 * Draws turfwar's images: the status glyphs, the status pills (light and dark), and a file
 * icon. `bun assets/build-glyphs.ts` writes them to assets/glyphs/, SVG and a 3x PNG of each.
 *
 * GitHub Markdown has no colours of its own: the pills are pictures of the mockup's pills.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Kind = 'approved' | 'partly-approved' | 'stale' | 'needs-review';

const THUMB =
  '<path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/><path d="M7 10v12"/>';

/** The 24×24 drawing of each status, in one colour. */
function icon(kind: Kind, color: string): string {
  const stroke = `fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
  switch (kind) {
    case 'approved':
      return `<g fill="${color}" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${THUMB}</g>`;
    case 'partly-approved':
      return `<g ${stroke}>${THUMB}</g>`;
    case 'stale':
      return `<mask id="clock-cut"><rect width="24" height="24" fill="white"/><circle cx="18.5" cy="18.5" r="6.5" fill="black"/></mask><g ${stroke} mask="url(#clock-cut)">${THUMB}</g><g ${stroke}><circle cx="18.5" cy="18.5" r="4.5"/><path d="M18.5 16.4v2.1l1.4 1"/></g>`;
    case 'needs-review':
      return `<g ${stroke}><circle cx="12" cy="12" r="10"/><path d="M17 12h.01"/><path d="M12 12h.01"/><path d="M7 12h.01"/></g>`;
  }
}

// A bright green and amber on dark; darker shades of the same hues on light.
const ICON = { dark: { ok: '#00d492', warn: '#ffb900' }, light: { ok: '#059669', warn: '#b45309' } } as const;

// The mockup's pill colours: GitHub's success / attention / neutral, per theme.
const PILL = {
  dark: {
    ok: { bg: '#12261e', border: '#1f6f3a', text: '#56d364' },
    warn: { bg: '#272115', border: '#9e6a03', text: '#e3b341' },
    neutral: { bg: '#151b23', border: '#3d444d', text: '#9198a1' },
  },
  light: {
    ok: { bg: '#dafbe1', border: '#aceebb', text: '#116329' },
    warn: { bg: '#fff8c5', border: '#f2d36b', text: '#6c4400' },
    neutral: { bg: '#f6f8fa', border: '#d1d9e0', text: '#59636e' },
  },
} as const;

const LABEL: Record<Kind, { text: string; width: number; tone: 'ok' | 'warn' | 'neutral' }> = {
  approved: { text: 'Approved', width: 58, tone: 'ok' },
  'partly-approved': { text: 'Partly approved', width: 94, tone: 'warn' },
  stale: { text: 'Stale', width: 32, tone: 'warn' },
  'needs-review': { text: 'Needs review', width: 79, tone: 'neutral' },
};

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif";

function pill(kind: Kind, theme: 'light' | 'dark'): string {
  const { text, width, tone } = LABEL[kind];
  const colors = PILL[theme][tone];
  const iconColor = kind === 'approved' ? ICON[theme].ok : ICON[theme].warn;
  const total = 7 + 14 + 5 + width + 9;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" viewBox="0 0 ${total} 20" role="img" aria-label="${text}">
<rect x="0.5" y="0.5" width="${total - 1}" height="19" rx="9.5" fill="${colors.bg}" stroke="${colors.border}"/>
<g transform="translate(7 3) scale(0.5833)">${icon(kind, iconColor)}</g>
<text x="26" y="14.2" font-family="${FONT}" font-size="12" font-weight="600" fill="${colors.text}" textLength="${width}" lengthAdjust="spacing">${text}</text>
</svg>
`;
}

/** One colour that reads on both themes, for the small marks inside text and tables. */
function glyph(kind: Kind): string {
  const color = kind === 'approved' ? '#2ea043' : '#d29922';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${icon(kind, color)}</svg>\n`;
}

/** GitHub's merged purple, in the shade that reads on both themes; lucide's git-merge. */
const MERGED = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#8957e5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>\n`;

const FILE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#8b949e" stroke-width="1.4" stroke-linejoin="round"><path d="M4 1.5h5.5l3 3v10h-8.5z"/><path d="M9.5 1.5v3h3"/></svg>\n`;

const out = join(import.meta.dir, 'glyphs');
mkdirSync(out, { recursive: true });
// One owner group's approval: the approved thumb in outline, so the solid one keeps meaning
// "every group approved".
const GROUP_APPROVED = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${icon('partly-approved', '#2ea043')}</svg>\n`;

const files: Record<string, string> = { 'file.svg': FILE_ICON, 'merged.svg': MERGED, 'group-approved.svg': GROUP_APPROVED };
for (const kind of Object.keys(LABEL) as Kind[]) {
  files[`${kind}.svg`] = glyph(kind);
  files[`pill-${kind}-light.svg`] = pill(kind, 'light');
  files[`pill-${kind}-dark.svg`] = pill(kind, 'dark');
}
for (const [name, svg] of Object.entries(files)) {
  writeFileSync(join(out, name), svg);
  const png = join(out, name.replace(/\.svg$/, '.png'));
  const result = spawnSync('rsvg-convert', ['--zoom', '3', join(out, name), '-o', png]);
  if (result.status !== 0) console.warn(`no PNG for ${name}: is rsvg-convert installed?`);
}
console.log(`wrote ${Object.keys(files).length} images to ${out}`);
