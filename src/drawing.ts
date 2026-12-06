/**
 * SVG drawings in the mockup's style: the status icons, pills, and an owner group's row.
 *
 * Shared by the static assets (`assets/build-glyphs.ts`) and the images the action generates when
 * it may publish them to a branch. Text is laid out by the reader's browser in GitHub's own fonts;
 * widths are estimated only where two pieces of text must not meet.
 */

export type Theme = 'light' | 'dark';
export type IconKind = 'approved' | 'partly-approved' | 'stale' | 'needs-review' | 'comment';
export type Tone = 'ok' | 'warn' | 'neutral';

export const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif";
export const MONO = "ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace";

/** GitHub's text colours per theme, and the mockup's +/− colours. */
export const TEXT = {
  light: { fg: '#1f2328', muted: '#59636e', add: '#1a7f37', del: '#d1242f' },
  dark: { fg: '#f0f6fc', muted: '#9198a1', add: '#3fb950', del: '#f85149' },
} as const;

/** A bright green and amber on dark; darker shades of the same hues on light. */
export const ICON = { dark: { ok: '#00d492', warn: '#ffb900' }, light: { ok: '#059669', warn: '#b45309' } } as const;

/** The mockup's pill colours: GitHub's success / attention / neutral, per theme. */
export const PILL = {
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

const THUMB =
  '<path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/><path d="M7 10v12"/>';

/** The 24×24 drawing of an icon, in one colour. */
export function icon(kind: IconKind, color: string): string {
  const stroke = `fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
  switch (kind) {
    case 'approved':
      return `<g fill="${color}" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${THUMB}</g>`;
    case 'partly-approved':
      return `<g ${stroke}>${THUMB}</g>`;
    case 'stale': {
      // A fixed id: each drawing holds one clock, and the same picture must always hash the same.
      const id = 'clock-cut';
      return `<mask id="${id}"><rect width="24" height="24" fill="white"/><circle cx="18.5" cy="18.5" r="6.5" fill="black"/></mask><g ${stroke} mask="url(#${id})">${THUMB}</g><g ${stroke}><circle cx="18.5" cy="18.5" r="4.5"/><path d="M18.5 16.4v2.1l1.4 1"/></g>`;
    }
    case 'needs-review':
      return `<g ${stroke}><circle cx="12" cy="12" r="10"/><path d="M17 12h.01"/><path d="M12 12h.01"/><path d="M7 12h.01"/></g>`;
    case 'comment':
      return `<g ${stroke}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/></g>`;
  }
}

export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Advance widths per 1000 units of font size, after Helvetica/Arial: close enough to GitHub's
// sans fonts to keep two runs of text apart, and to size a pill around its words.
const NARROW = new Set([...'iljtf.,:;|!\'·']);
const SEMI = new Set([...'rI()[]-"']);
const WIDE = new Set([...'mwMW%']);
const WIDEST = new Set(['@']);

export function textWidth(text: string, size: number, { bold = false, mono = false } = {}): number {
  if (mono) return text.length * size * 0.6;
  let units = 0;
  for (const char of text) {
    if (char === ' ' || char === ' ') units += 278;
    else if (NARROW.has(char)) units += 250;
    else if (SEMI.has(char)) units += 333;
    else if (WIDE.has(char)) units += 860;
    else if (WIDEST.has(char)) units += 1015;
    else if (/[A-Z]/.test(char)) units += 667;
    else units += 556;
  }
  return (units / 1000) * size * (bold ? 1.06 : 1);
}

export interface PillShape {
  /** An SVG fragment, drawn at the given offset. */
  svg: string;
  width: number;
}

/**
 * A pill: rounded, bordered, tinted by tone, an optional icon and its words. `textLength` holds the
 * words to the estimated width: a font a little wider or narrower than estimated never spills out.
 */
export function pill(
  text: string,
  tone: Tone,
  iconKind: IconKind | null,
  theme: Theme,
  { x = 0, y = 0, iconColor, width }: { x?: number; y?: number; iconColor?: string; width?: number } = {},
): PillShape {
  const colors = PILL[theme][tone];
  const words = width ?? Math.ceil(textWidth(text, 12, { bold: true }));
  const textX = iconKind ? 26 : 9;
  const total = textX + words + 9;
  const color = iconColor ?? (tone === 'ok' ? ICON[theme].ok : ICON[theme].warn);
  const svg = [
    `<g transform="translate(${x} ${y})">`,
    `<rect x="0.5" y="0.5" width="${total - 1}" height="19" rx="9.5" fill="${colors.bg}" stroke="${colors.border}"/>`,
    iconKind ? `<g transform="translate(7 3) scale(0.5833)">${icon(iconKind, color)}</g>` : '',
    `<text x="${textX}" y="14.2" font-family="${SANS}" font-size="12" font-weight="600" fill="${colors.text}" textLength="${words}" lengthAdjust="spacing">${escapeXml(text)}</text>`,
    '</g>',
  ].join('');
  return { svg, width: total };
}

const svgDocument = (width: number, height: number, label: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(label)}">${body}</svg>\n`;

/** A pill on its own, as a whole SVG document. */
export function pillSvg(
  text: string,
  tone: Tone,
  iconKind: IconKind | null,
  theme: Theme,
  options: { iconColor?: string; width?: number } = {},
): string {
  const shape = pill(text, tone, iconKind, theme, options);
  return svgDocument(shape.width, 20, text, shape.svg);
}

export type StatusKind = 'ok' | 'part' | 'stale' | 'wait';

/** Each status's pill: words, their measured width in GitHub's font, tone and icon. */
export const STATUS_PILL: Record<StatusKind, { text: string; width: number; tone: Tone; icon: IconKind }> = {
  ok: { text: 'Approved', width: 58, tone: 'ok', icon: 'approved' },
  part: { text: 'Partly approved', width: 94, tone: 'warn', icon: 'partly-approved' },
  stale: { text: 'Stale', width: 32, tone: 'warn', icon: 'stale' },
  wait: { text: 'Needs review', width: 79, tone: 'neutral', icon: 'needs-review' },
};

export function statusPill(kind: StatusKind, theme: Theme, at: { x?: number; y?: number } = {}): PillShape {
  const { text, width, tone, icon: iconKind } = STATUS_PILL[kind];
  return pill(text, tone, iconKind, theme, { ...at, width });
}

export function statusPillSvg(kind: StatusKind, theme: Theme): string {
  const shape = statusPill(kind, theme);
  return svgDocument(shape.width, 20, STATUS_PILL[kind].text, shape.svg);
}

export interface RowSpec {
  kind: StatusKind;
  owners: readonly string[];
  fileCount: number;
  additions: number;
  deletions: number;
  /** Who approved or still has to: right-aligned and muted, as in the mockup. */
  who: string;
}

/** The width the row images are drawn at: the conversation column of a pull request. */
export const ROW_WIDTH = 740;

/**
 * An owner group's headline, as the mockup draws it: status pill, owners in bold monospace, the
 * size with its +/− in green and red, and who reviews right-aligned and muted. When the two sides
 * would meet, who reviews moves to a second line.
 */
export function rowSvg(row: RowSpec, theme: Theme, width = ROW_WIDTH): string {
  const text = TEXT[theme];
  const status = statusPill(row.kind, theme, { y: 2 });
  const left = status.width + 8;
  const ownerRuns = row.owners.flatMap((owner, index) => [
    ...(index > 0 ? [`<tspan font-family="${SANS}" font-weight="400" fill="${text.muted}"> or </tspan>`] : []),
    `<tspan font-family="${MONO}" font-weight="700" fill="${text.fg}">${escapeXml(owner)}</tspan>`,
  ]);
  const fileCountText = `  ${row.fileCount} file${row.fileCount === 1 ? '' : 's'} · `;
  const leftText = [
    ...ownerRuns,
    `<tspan font-family="${SANS}" fill="${text.muted}">${fileCountText}</tspan>`,
    `<tspan font-family="${SANS}" fill="${text.add}">+${row.additions}</tspan>`,
    `<tspan font-family="${SANS}" fill="${text.muted}"> </tspan>`,
    `<tspan font-family="${SANS}" fill="${text.del}">−${row.deletions}</tspan>`,
  ].join('');

  const ownersWidth =
    row.owners.reduce((sum, owner) => sum + textWidth(owner, 13, { mono: true }), 0) + (row.owners.length - 1) * textWidth(' or ', 13);
  const leftWidth = left + ownersWidth + textWidth(`  ${row.fileCount} files · +${row.additions} −${row.deletions}`, 13);
  // Estimates run about a tenth short of some fonts: keep a margin before letting the sides share a line.
  const sharesLine = leftWidth * 1.1 + textWidth(row.who, 13) * 1.1 + 24 <= width;
  const height = sharesLine ? 24 : 44;
  const whoY = sharesLine ? 16.5 : 38;

  const body = [
    status.svg,
    // Spaces between the runs are the layout: keep them.
    `<text x="${left}" y="16.5" font-size="13" xml:space="preserve" style="white-space:pre">${leftText}</text>`,
    `<text x="${width}" y="${whoY}" text-anchor="end" font-family="${SANS}" font-size="13" fill="${text.muted}">${escapeXml(row.who)}</text>`,
  ].join('');
  const label = `${STATUS_PILL[row.kind].text} · ${row.owners.join(' or ')} · ${row.fileCount} file${row.fileCount === 1 ? '' : 's'} · +${row.additions} −${row.deletions} · ${row.who}`;
  return svgDocument(width, height, label, body);
}
