/**
 * The whole map as one drawing, the way the design lays it out: title, the stack (next to land,
 * the owner × pull request grid, the legend), this pull request's owner groups with their files,
 * and the footer. Used when the action may publish images; GitHub's Markdown cannot style any of
 * this. Browsers show an SVG loaded through `<img>` as a flat picture, links inside it included:
 * the links are written beside it.
 *
 * Text runs are placed one after another at estimated widths and held to them with `textLength`: a
 * font a little off the estimate stretches or tightens a run instead of overlapping the next.
 */
import {
  ICON,
  type IconKind,
  MONO,
  PILL,
  SANS,
  type StatusKind,
  TEXT,
  type Theme,
  type Tone,
  escapeXml,
  icon,
  pill,
  statusPill,
  textWidth,
} from './drawing.js';
import { type GroupView, type Kind, type Level, type PrModel, type StackEntry, levelOf, nextToLand, ordinal, stackRows } from './model.js';

export const MAP_WIDTH = 760;

const PALETTE = {
  light: { accent: '#0969da', border: '#d1d9e0', subtle: '#f6f8fa', merged: '#8250df' },
  dark: { accent: '#4493f8', border: '#3d444d', subtle: '#151b23', merged: '#ab7df8' },
} as const;

const MERGE_ICON = (color: string) =>
  `<g fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></g>`;
const FILE_ICON = (color: string) =>
  `<g fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"><path d="M6 2.5h8l4 4v15H6z"/><path d="M14 2.5v4h4"/></g>`;

export interface MapImageInput {
  model: PrModel;
  /** The stack, bottom first; null on its own. */
  stack: readonly StackEntry[] | null;
  /** What each group's line says about its reviewers, in the words of the Markdown map. */
  describe: (group: GroupView) => string;
}

/** One piece of a line: its width, and how to draw it with its left edge at x on a line centred at y. */
interface Piece {
  width: number;
  draw: (x: number, middle: number) => string;
  /** Space before it, unless it starts a line. */
  gap?: number;
}

interface TextStyle {
  size: number;
  fill: string;
  bold?: boolean;
  mono?: boolean;
}

function textPiece(text: string, style: TextStyle, gap = 6): Piece {
  const width = Math.ceil(textWidth(text, style.size, { bold: style.bold, mono: style.mono }));
  return {
    width,
    gap,
    draw: (x, middle) =>
      `<text x="${x}" y="${middle + style.size * 0.36}" font-family="${style.mono ? MONO : SANS}" font-size="${style.size}"${style.bold ? ' font-weight="600"' : ''} fill="${style.fill}" textLength="${width}" lengthAdjust="spacing">${escapeXml(text)}</text>`,
  };
}

function iconPiece(drawing: string, size: number, gap = 6): Piece {
  return {
    width: size,
    gap,
    draw: (x, middle) => `<g transform="translate(${x} ${middle - size / 2}) scale(${size / 24})">${drawing}</g>`,
  };
}

function pillPiece(shape: (x: number, y: number) => { svg: string; width: number }, gap = 8): Piece {
  const width = shape(0, 0).width;
  return { width, gap, draw: (x, middle) => shape(x, middle - 10).svg };
}

/** Lay pieces out left to right from `left`, wrapping at `right`; returns the drawing and the y below it. */
function flow(pieces: readonly Piece[], left: number, right: number, top: number, lineHeight: number): { svg: string; bottom: number } {
  const parts: string[] = [];
  let x = left;
  let middle = top + lineHeight / 2;
  pieces.forEach((piece, index) => {
    const gap = index === 0 || x === left ? 0 : (piece.gap ?? 6);
    if (x !== left && x + gap + piece.width > right) {
      x = left;
      middle += lineHeight;
      parts.push(piece.draw(x, middle));
      x += piece.width;
      return;
    }
    parts.push(piece.draw(x + gap, middle));
    x += gap + piece.width;
  });
  return { svg: parts.join(''), bottom: middle + lineHeight / 2 };
}

const LEVEL_KIND: Record<Level, StatusKind> = { full: 'ok', part: 'part', none: 'wait' };

/** The 24×24 drawing for a status: `whole` for a pull request (solid thumb when approved), else one group. */
function statusIcon(kind: Kind | 'merged', theme: Theme, whole: boolean): string {
  const ok = ICON[theme].ok;
  const warn = ICON[theme].warn;
  switch (kind) {
    case 'ok':
      return whole ? icon('approved', ok) : icon('partly-approved', ok);
    case 'part':
      return icon('partly-approved', warn);
    case 'stale':
      return icon('stale', warn);
    case 'wait':
      return icon('needs-review', warn);
    default:
      return MERGE_ICON(PALETTE[theme].merged);
  }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function mapSvg(input: MapImageInput, theme: Theme): string {
  const { model, stack } = input;
  const text = TEXT[theme];
  const palette = PALETTE[theme];
  const width = MAP_WIDTH;
  const parts: string[] = [];
  let y = 0;

  // Title.
  const title = flow([textPiece('Code-owner review map', { size: 16, fill: text.fg, bold: true }), textPiece(`head ${model.headSha.slice(0, 7)}`, { size: 12, fill: text.muted }, 10)], 0, width, y, 26);
  parts.push(title.svg);
  y = title.bottom + 8;

  const groupCount = model.groups.length;
  const countOf = (kind: Kind) => model.groups.filter((group) => group.kind === kind).length;
  const summaryParts = [`${countOf('ok')} of ${plural(groupCount, 'owner group')} approved`];
  if (countOf('part')) summaryParts.push(`${countOf('part')} partly approved`);
  if (countOf('stale')) summaryParts.push(`${countOf('stale')} stale`);
  if (countOf('wait')) summaryParts.push(`${countOf('wait')} need${countOf('wait') === 1 ? 's' : ''} review`);
  const level = levelOf(Object.fromEntries(model.groups.map((group) => [group.key, group])));

  // The stack.
  const entries = stack && stack.length > 1 ? stack : null;
  if (entries) {
    parts.push(flow([textPiece('Stack', { size: 14, fill: text.fg, bold: true })], 0, width, y, 22).svg);
    y += 26;

    const label = (entry: StackEntry) => `${ordinal(entries.indexOf(entry) + 1)} (#${entry.number})`;
    const landing = nextToLand(entries);
    const pieces: Piece[] = [];
    for (const entry of entries.filter((candidate) => candidate.state === 'merged')) {
      const words = `${label(entry)} merged`;
      pieces.push(
        pillPiece((x, top) => {
          const pillWidth = Math.ceil(textWidth(words, 12, { bold: true })) + 18;
          return {
            width: pillWidth,
            svg: `<g transform="translate(${x} ${top})"><rect x="0" y="0" width="${pillWidth}" height="20" rx="10" fill="${palette.merged}"/><text x="9" y="14.2" font-family="${SANS}" font-size="12" font-weight="600" fill="#ffffff" textLength="${pillWidth - 18}" lengthAdjust="spacing">${escapeXml(words)}</text></g>`,
          };
        }, 8),
      );
    }
    if (landing) {
      const { entry, blockers, above } = landing;
      pieces.push(textPiece('Next to land:', { size: 14, fill: text.fg, bold: true }, 8));
      pieces.push(textPiece(`${label(entry)} ${entry.title}`, { size: 14, fill: palette.accent }));
      if (blockers.length === 0) {
        pieces.push(pillPiece((x, top) => pill('ready to merge', 'ok', 'approved', theme, { x, y: top })));
      } else {
        const words = `needs review from ${blockers
          .map(({ key, status }) => key.split(' ').join(' or ') + (status.kind === 'stale' ? ' (stale)' : status.kind === 'part' ? ` (${status.have} of ${status.need})` : ''))
          .join(', ')}`;
        const iconKind: IconKind = levelOf(entry.statuses) === 'part' ? 'partly-approved' : 'needs-review';
        pieces.push(pillPiece((x, top) => pill(words, 'neutral', iconKind, theme, { x, y: top })));
      }
      if (above > 0) pieces.push(textPiece(`${plural(above, 'PR')} stacked on it`, { size: 13, fill: text.muted }, 8));
    } else {
      pieces.push(textPiece('Every pull request in the stack has merged.', { size: 14, fill: text.fg }, 8));
    }
    const landingLine = flow(pieces, 0, width, y, 26);
    parts.push(landingLine.svg);
    y = landingLine.bottom + 10;

    // The grid.
    const ownerKeys = stackRows(entries);
    const ownerWidth = Math.max(170, ...ownerKeys.map((key) => Math.ceil(textWidth(key.split(' ').join(' or '), 13, { mono: true })) + 28));
    const columnWidth = (width - ownerWidth) / entries.length;
    const headerHeight = 36;
    const rowHeight = 32;
    const gridHeight = headerHeight + ownerKeys.length * rowHeight;
    const grid: string[] = [
      `<rect x="0.5" y="${y + 0.5}" width="${width - 1}" height="${gridHeight - 1}" rx="6" fill="none" stroke="${palette.border}"/>`,
      `<path d="M0.5 ${y + headerHeight} V${y + 6.5} a6 6 0 0 1 6 -6 H${width - 6.5} a6 6 0 0 1 6 6 V${y + headerHeight} Z" fill="${palette.subtle}"/>`,
      `<line x1="0" y1="${y + headerHeight}" x2="${width}" y2="${y + headerHeight}" stroke="${palette.border}"/>`,
    ];
    ownerKeys.forEach((_key, index) => {
      if (index % 2 === 1)
        grid.push(`<rect x="1" y="${y + headerHeight + index * rowHeight}" width="${width - 2}" height="${rowHeight}" fill="${palette.subtle}"${index === ownerKeys.length - 1 ? ' rx="5"' : ''}/>`);
    });
    for (let column = 0; column < entries.length; column++) {
      const x = ownerWidth + column * columnWidth;
      grid.push(`<line x1="${x}" y1="${y}" x2="${x}" y2="${y + gridHeight}" stroke="${palette.border}"/>`);
    }
    grid.push(flow([textPiece('Owner', { size: 13, fill: text.fg, bold: true })], 12, ownerWidth, y + 6, 24).svg);
    entries.forEach((entry, column) => {
      const left = ownerWidth + column * columnWidth + 10;
      const isCurrent = entry.number === model.number;
      const mark = entry.state === 'merged' ? MERGE_ICON(palette.merged) : statusIcon(LEVEL_KIND[levelOf(entry.statuses)], theme, true);
      const header: Piece[] = [iconPiece(mark, 16), textPiece(label(entry), { size: 13, fill: palette.accent, bold: isCurrent })];
      if (isCurrent) header.push(textPiece('(this PR)', { size: 12, fill: text.muted }, 4));
      grid.push(flow(header, left, left + columnWidth - 14, y + 6, 24).svg);
    });
    ownerKeys.forEach((key, index) => {
      const top = y + headerHeight + index * rowHeight;
      grid.push(flow([textPiece(key.split(' ').join(' or '), { size: 13, fill: text.fg, mono: true })], 12, ownerWidth - 8, top + 4, 24).svg);
      entries.forEach((entry, column) => {
        const left = ownerWidth + column * columnWidth + 12;
        const status = entry.statuses[key];
        const cell: Piece[] = !status
          ? [textPiece('—', { size: 13, fill: text.muted })]
          : [iconPiece(statusIcon(status.kind, theme, false), 16), ...(status.kind === 'part' ? [textPiece(`${status.have}/${status.need}`, { size: 13, fill: text.fg }, 5)] : [])];
        grid.push(flow(cell, left, left + columnWidth - 16, top + 4, 24).svg);
      });
    });
    parts.push(grid.join(''));
    y += gridHeight + 10;

    // The legend.
    const legend: Piece[] = [];
    const legendEntry = (drawing: string, words: string) => legend.push(iconPiece(drawing, 14, 12), textPiece(words, { size: 12, fill: text.muted }, 4));
    legendEntry(statusIcon('ok', theme, true), 'every group approved');
    legendEntry(statusIcon('ok', theme, false), 'approved');
    legendEntry(statusIcon('part', theme, false), 'partly approved');
    legendEntry(statusIcon('stale', theme, false), 'stale');
    legendEntry(statusIcon('wait', theme, false), 'needs review');
    if (entries.some((entry) => entry.state === 'merged')) legendEntry(MERGE_ICON(palette.merged), 'merged');
    legend.push(textPiece('— no files for that owner', { size: 12, fill: text.muted }, 12));
    const legendLine = flow(legend, 0, width, y, 22);
    parts.push(legendLine.svg);
    y = legendLine.bottom + 12;

    const position = entries.findIndex((entry) => entry.number === model.number);
    const heading = flow(
      [textPiece(`This PR · ${ordinal(position + 1)} (#${model.number})`, { size: 14, fill: text.fg, bold: true }), textPiece(summaryParts.join(' · '), { size: 13, fill: text.muted }, 10)],
      0,
      width,
      y,
      24,
    );
    parts.push(heading.svg);
    y = heading.bottom + 8;
  } else if (groupCount > 0) {
    const summary = flow([iconPiece(statusIcon(LEVEL_KIND[level], theme, true), 16), textPiece(summaryParts.join(' · '), { size: 14, fill: text.fg })], 0, width, y, 24);
    parts.push(summary.svg);
    y = summary.bottom + 8;
  }

  if (groupCount === 0) {
    parts.push(flow([textPiece('No file in this pull request has a code owner.', { size: 14, fill: text.fg })], 0, width, y, 24).svg);
    y += 32;
  }

  // Every group approved: the design's green banner.
  if (groupCount > 0 && countOf('ok') === groupCount) {
    const colors = PILL[theme].ok;
    parts.push(
      `<rect x="0.5" y="${y + 0.5}" width="${width - 1}" height="35" rx="6" fill="${colors.bg}" stroke="${colors.border}"/>`,
      flow([iconPiece(icon('approved', ICON[theme].ok), 16), textPiece('Every owner group has approved the current head.', { size: 13, fill: colors.text, bold: true })], 12, width - 12, y + 6, 24).svg,
    );
    y += 46;
  }

  // The owner groups, one bordered row each, files below.
  if (groupCount > 0) {
    const box: string[] = [];
    const boxTop = y;
    const inner = { left: 12, right: width - 12 };
    model.groups.forEach((group, index) => {
      if (index > 0) box.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="${palette.border}"/>`);
      y += 10;
      const additions = group.files.reduce((sum, file) => sum + file.additions, 0);
      const deletions = group.files.reduce((sum, file) => sum + file.deletions, 0);
      const left: Piece[] = [pillPiece((x, top) => statusPill(group.kind, theme, { x, y: top }), 0)];
      group.owners.forEach((owner, ownerIndex) => {
        if (ownerIndex > 0) left.push(textPiece('or', { size: 13, fill: text.muted }, 6));
        left.push(textPiece(owner, { size: 13, fill: text.fg, bold: true, mono: true }, 8));
      });
      left.push(textPiece(`${plural(group.files.length, 'file')} ·`, { size: 13, fill: text.muted }, 8));
      left.push(textPiece(`+${additions}`, { size: 13, fill: text.add }, 5));
      left.push(textPiece(`−${deletions}`, { size: 13, fill: text.del }, 5));
      const leftWidth = left.reduce((sum, piece, pieceIndex) => sum + piece.width + (pieceIndex === 0 ? 0 : (piece.gap ?? 6)), 0);
      const who = [input.describe(group), ...(group.changesRequestedBy.length ? [`changes requested by ${group.changesRequestedBy.join(', ')}`] : [])].join(' · ');
      const whoWidth = Math.ceil(textWidth(who, 13));
      const headline = flow(left, inner.left, inner.right, y, 26);
      box.push(headline.svg);
      const sharesLine = inner.left + leftWidth + 16 + whoWidth <= inner.right && headline.bottom - y <= 26;
      const whoMiddle = sharesLine ? y + 13 : headline.bottom + 11;
      box.push(
        `<text x="${inner.right}" y="${whoMiddle + 4.7}" text-anchor="end" font-family="${SANS}" font-size="13" fill="${text.muted}" textLength="${Math.min(whoWidth, inner.right - inner.left)}" lengthAdjust="spacing">${escapeXml(who)}</text>`,
      );
      y = sharesLine ? headline.bottom : headline.bottom + 22;

      const isOpen = group.kind !== 'ok';
      box.push(flow([textPiece(`${isOpen ? '▾' : '▸'} ${plural(group.files.length, 'file')}`, { size: 13, fill: palette.accent })], inner.left, inner.right, y, 22).svg);
      y += 22;
      if (isOpen) {
        for (const file of group.files) {
          const line: Piece[] = [
            iconPiece(FILE_ICON(text.muted), 15, 0),
            textPiece(file.path, { size: 12, fill: palette.accent, mono: true }, 5),
            textPiece(`+${file.additions}`, { size: 12, fill: text.add }, 8),
            textPiece(`−${file.deletions}`, { size: 12, fill: text.del }, 4),
          ];
          if (file.changeSinceApproval) {
            const { by, since, stats } = file.changeSinceApproval;
            const words = `changed since ${by} approved at ${since}${stats ? `: +${stats.additions} −${stats.deletions}` : ''}`;
            line.push(pillPiece((x, top) => pill(words, 'warn', 'stale', theme, { x, y: top }), 8));
          }
          if (file.unresolvedThreads > 0) {
            const words = `${file.unresolvedThreads} unresolved`;
            line.push(pillPiece((x, top) => pill(words, 'warn', 'comment', theme, { x, y: top }), 6));
          }
          const fileLine = flow(line, inner.left + 4, inner.right, y, 24);
          box.push(fileLine.svg);
          y = fileLine.bottom;
        }
      }
      if (group.teamsWithUnknownMembers.length > 0) {
        const note = flow([textPiece(`Can't read the members of ${group.teamsWithUnknownMembers.join(', ')}: list them under teams: in the turfwar config.`, { size: 12, fill: text.muted })], inner.left, inner.right, y, 20);
        box.push(note.svg);
        y = note.bottom;
      }
      y += 8;
    });
    parts.push(`<rect x="0.5" y="${boxTop + 0.5}" width="${width - 1}" height="${y - boxTop - 1}" rx="6" fill="none" stroke="${palette.border}"/>`, box.join(''));
    y += 10;
  }

  if (model.unownedFiles.length > 0) {
    const shown = model.unownedFiles.slice(0, 6).map((file) => file.path).join(', ');
    const more = model.unownedFiles.length > 6 ? ` and ${model.unownedFiles.length - 6} more` : '';
    const unowned = flow([textPiece(`No code owner: ${shown}${more}`, { size: 12, fill: text.muted })], 0, width, y, 20);
    parts.push(unowned.svg);
    y = unowned.bottom + 4;
  }
  const footer = flow([textPiece('Recomputed on every push, review and restack · advisory only, merging is still gated by CODEOWNERS', { size: 12, fill: text.muted })], 0, width, y, 20);
  parts.push(footer.svg);
  y = footer.bottom + 2;

  const height = Math.ceil(y);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Code-owner review map">${parts.join('')}</svg>\n`;
}

/** The map's words, for alt text and for readers that cannot show the picture. */
export function mapAltText(input: MapImageInput): string {
  const { model, stack } = input;
  const rows = model.groups.map((group) => `${group.owners.join(' or ')}: ${input.describe(group)}`);
  const entries = stack && stack.length > 1 ? stack : null;
  const landing = entries ? nextToLand(entries) : null;
  const next = landing ? ` Next to land: ${ordinal(landing.position)} (#${landing.entry.number}) ${landing.entry.title}.` : '';
  return `Code-owner review map.${next} ${rows.join('; ')}.`;
}

export type { Tone };
