/**
 * The map drawn the way the design lays it out, in pieces: the title, the stack (next to land, the
 * owner × pull request grid, the legend, "This PR"), each owner group's headline, each file line,
 * the pills, and the footer. Used when the action may publish images; GitHub's Markdown cannot
 * style any of this. A picture shown through `<img>` ignores clicks, so the map is cut where it is
 * clicked: a group's headline is the summary of a `<details>`, a file line sits inside a link.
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
import type { FileLabel } from './render.js';
import { type GroupView, type Kind, type Level, type PrModel, type StackEntry, gridMarks, levelOf, ordinal, stackRows } from './model.js';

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

const svgDocument = (width: number, height: number, label: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}" role="img" aria-label="${escapeXml(label)}">${body}</svg>\n`;

/** One section of the map as a picture, with the words a reader without it needs. */
export interface Drawing {
  svg: Record<Theme, string>;
  alt: string;
}

const both = (draw: (theme: Theme) => string, alt: string): Drawing => ({ svg: { light: draw('light'), dark: draw('dark') }, alt });

function summaryOf(model: PrModel): string {
  const groupCount = model.groups.length;
  const countOf = (kind: Kind) => model.groups.filter((group) => group.kind === kind).length;
  const parts = [`${countOf('ok')} of ${plural(groupCount, 'owner group')} approved`];
  if (countOf('part')) parts.push(`${countOf('part')} partly approved`);
  if (countOf('stale')) parts.push(`${countOf('stale')} stale`);
  if (countOf('wait')) parts.push(`${countOf('wait')} need${countOf('wait') === 1 ? 's' : ''} review`);
  return parts.join(' · ');
}

const isEveryGroupApproved = (model: PrModel) => model.groups.length > 0 && model.groups.every((group) => group.kind === 'ok');

/** The design's green banner, drawn at y; returns the drawing and the height it takes. */
function banner(theme: Theme, y: number, width: number): { svg: string; height: number } {
  const colors = PILL[theme].ok;
  return {
    svg:
      `<rect x="0.5" y="${y + 0.5}" width="${width - 1}" height="35" rx="6" fill="${colors.bg}" stroke="${colors.border}"/>` +
      flow([iconPiece(icon('approved', ICON[theme].ok), 16), textPiece('Every owner group has approved the current head.', { size: 13, fill: colors.text, bold: true })], 12, width - 12, y + 6, 24).svg,
    height: 46,
  };
}

/**
 * The top of the map: its title and head; on its own, the summary (and the banner when every group
 * approved) follow. In a stack those belong under "This PR", drawn by {@link stackDrawing}.
 */
export function headDrawing(input: MapImageInput): Drawing {
  const { model } = input;
  const inStack = Boolean(input.stack && input.stack.length > 1);
  const draw = (theme: Theme) => {
    const text = TEXT[theme];
    const parts: string[] = [];
    const title = flow([textPiece('Code-owner review map', { size: 16, fill: text.fg, bold: true }), textPiece(`head ${model.headSha.slice(0, 7)}`, { size: 12, fill: text.muted }, 10)], 0, MAP_WIDTH, 0, 26);
    parts.push(title.svg);
    let y = title.bottom + 6;
    if (!inStack) {
      const level = levelOf(Object.fromEntries(model.groups.map((group) => [group.key, group])));
      const line =
        model.groups.length === 0
          ? flow([textPiece('No file in this pull request has a code owner.', { size: 14, fill: text.fg })], 0, MAP_WIDTH, y, 24)
          : flow([iconPiece(statusIcon(LEVEL_KIND[level], theme, true), 16), textPiece(summaryOf(model), { size: 14, fill: text.fg })], 0, MAP_WIDTH, y, 24);
      parts.push(line.svg);
      y = line.bottom + 6;
      if (isEveryGroupApproved(model)) {
        const drawn = banner(theme, y, MAP_WIDTH);
        parts.push(drawn.svg);
        y += drawn.height;
      }
    }
    return svgDocument(MAP_WIDTH, y + 2, 'Code-owner review map', parts.join(''));
  };
  return both(draw, inStack ? `Code-owner review map · head ${model.headSha.slice(0, 7)}` : `Code-owner review map · ${summaryOf(model)}`);
}

/** One row of the stack grid: its picture, and the pull request it links to (null: the heading row, or this PR). */
export interface GridRow {
  drawing: Drawing;
  number: number | null;
}

/**
 * The stack in three parts: its title; the grid, a picture per row (the owner groups' heading, then
 * one per pull request, bottom of the stack first) so each pull request's row can sit in a link to
 * it; and the legend, "This PR" and its summary. Every row is {@link MAP_WIDTH} wide with the same
 * columns, so the rows line up at any size GitHub shows them.
 */
export function stackDrawing(input: MapImageInput): { title: Drawing; rows: GridRow[]; after: Drawing } | null {
  const { model } = input;
  const entries = input.stack && input.stack.length > 1 ? input.stack : null;
  if (!entries) return null;
  const label = (entry: StackEntry) => `${ordinal(entries.indexOf(entry) + 1)} (#${entry.number})`;
  const position = entries.findIndex((entry) => entry.number === model.number);
  const merged = entries.filter((entry) => entry.state === 'merged').map(label);

  const width = MAP_WIDTH;
  const ownerKeys = stackRows(entries);
  const labelWidth = Math.max(150, ...entries.map((entry) => 16 + 6 + Math.ceil(textWidth(label(entry), 13, { bold: true })) + (entry.number === model.number ? 4 + Math.ceil(textWidth('(this PR)', 12)) : 0) + 24));
  const columnWidth = Math.floor((width - labelWidth) / Math.max(1, ownerKeys.length));
  const columnLeft = (index: number) => labelWidth + index * columnWidth;
  const headingHeight = 44;
  const rowHeight = 32;

  /** The grid's frame for one row: sides, the separator above it, rounded corners at the ends. */
  const frame = (theme: Theme, height: number, place: 'top' | 'middle' | 'bottom', fill: string | null) => {
    const palette = PALETTE[theme];
    const r = 6;
    const right = width - 0.5;
    const bottom = height - 0.5;
    const top = place === 'top' ? 0.5 : 0;
    const shape =
      place === 'top'
        ? `M0.5 ${height} V${r + 0.5} a${r} ${r} 0 0 1 ${r} -${r} H${right - r} a${r} ${r} 0 0 1 ${r} ${r} V${height}`
        : place === 'bottom'
          ? `M0.5 0 V${bottom - r} a${r} ${r} 0 0 0 ${r} ${r} H${right - r} a${r} ${r} 0 0 0 ${r} -${r} V0`
          : `M0.5 0 V${height} M${right} 0 V${height}`;
    const area =
      place === 'top'
        ? `M0.5 ${height} V${r + 0.5} a${r} ${r} 0 0 1 ${r} -${r} H${right - r} a${r} ${r} 0 0 1 ${r} ${r} V${height} Z`
        : place === 'bottom'
          ? `M0.5 0 V${bottom - r} a${r} ${r} 0 0 0 ${r} ${r} H${right - r} a${r} ${r} 0 0 0 ${r} -${r} V0 Z`
          : `M0.5 0 H${right} V${height} H0.5 Z`;
    return [
      fill ? `<path d="${area}" fill="${fill}"/>` : '',
      // The line above every row but the heading: the heading's bottom edge, or the row before's.
      place === 'top' ? '' : `<line x1="0" y1="${top + 0.5}" x2="${width}" y2="${top + 0.5}" stroke="${palette.border}"/>`,
      `<path d="${shape}" fill="none" stroke="${palette.border}"/>`,
      `<line x1="${labelWidth + 0.5}" y1="0" x2="${labelWidth + 0.5}" y2="${height}" stroke="${palette.border}"/>`,
    ].join('');
  };

  const heading = (theme: Theme) => {
    const text = TEXT[theme];
    const parts = [frame(theme, headingHeight, 'top', PALETTE[theme].subtle)];
    parts.push(flow([textPiece('Pull request', { size: 13, fill: text.fg, bold: true })], 12, labelWidth, (headingHeight - 24) / 2, 24).svg);
    ownerKeys.forEach((key, index) => {
      // An owner's name in its column: whole when it fits, else its organization over its team.
      const name = key.split(' ').join(' or ');
      const room = columnWidth - 16;
      const fits = textWidth(name, 12, { mono: true }) <= room;
      const slash = name.indexOf('/');
      const lines = fits || slash < 0 ? [name] : [name.slice(0, slash + 1), name.slice(slash + 1)];
      lines.forEach((line, lineIndex) => {
        const lineWidth = Math.min(room, Math.ceil(textWidth(line, 12, { mono: true })));
        const middle = lines.length === 1 ? headingHeight / 2 : headingHeight / 2 + (lineIndex === 0 ? -7 : 8);
        parts.push(
          `<text x="${columnLeft(index) + 10}" y="${middle + 4.3}" font-family="${MONO}" font-size="12" font-weight="600" fill="${lineIndex === 0 && lines.length > 1 ? text.muted : text.fg}" textLength="${lineWidth}" lengthAdjust="spacingAndGlyphs">${escapeXml(line)}</text>`,
        );
      });
    });
    return svgDocument(width, headingHeight, 'Owner groups', parts.join(''));
  };

  const row = (entry: StackEntry, index: number) => (theme: Theme) => {
    const text = TEXT[theme];
    const palette = PALETTE[theme];
    const isLast = index === entries.length - 1;
    const height = rowHeight + (isLast ? 1 : 0);
    const parts = [frame(theme, height, isLast ? 'bottom' : 'middle', index % 2 === 1 ? palette.subtle : null)];
    const isCurrent = entry.number === model.number;
    const mark = entry.state === 'merged' ? MERGE_ICON(palette.merged) : statusIcon(LEVEL_KIND[levelOf(entry.statuses)], theme, true);
    const head: Piece[] = [iconPiece(mark, 16), textPiece(label(entry), { size: 13, fill: palette.accent, bold: isCurrent })];
    if (isCurrent) head.push(textPiece('(this PR)', { size: 12, fill: text.muted }, 4));
    parts.push(flow(head, 12, labelWidth - 6, 4, 24).svg);
    ownerKeys.forEach((key, column) => {
      const left = columnLeft(column) + 12;
      const status = entry.statuses[key];
      const cell: Piece[] = !status
        ? [textPiece('—', { size: 13, fill: text.muted })]
        : [iconPiece(statusIcon(status.kind, theme, false), 16), ...(status.kind === 'part' ? [textPiece(`${status.have}/${status.need}`, { size: 13, fill: text.fg }, 5)] : [])];
      parts.push(flow(cell, left, left + columnWidth - 16, 4, 24).svg);
    });
    return svgDocument(width, height, label(entry), parts.join(''));
  };

  const statusWords = (entry: StackEntry) =>
    ownerKeys.map((key) => `${key}: ${entry.statuses[key] ? KIND_WORDS[entry.statuses[key].kind] : 'no files'}`).join(', ');
  const rows: GridRow[] = [
    { drawing: both(heading, `Owner groups: ${ownerKeys.join(', ')}`), number: null },
    ...entries.map((entry, index) => {
      const heading = `${label(entry)}${entry.state === 'merged' ? ', merged' : ''}${entry.number === model.number ? ' (this PR)' : ''}`;
      return { drawing: both(row(entry, index), `${heading}: ${statusWords(entry)}`), number: entry.number === model.number ? null : entry.number };
    }),
  ];

  const title = both(
    (theme) => svgDocument(width, 26, 'Stack', flow([textPiece('Stack', { size: 14, fill: TEXT[theme].fg, bold: true })], 0, width, 0, 22).svg),
    `Stack: owners by pull request.${merged.length ? ` Merged: ${merged.join(', ')}.` : ''} This PR · ${ordinal(position + 1)} (#${model.number}): ${summaryOf(model)}.`,
  );

  const after = (theme: Theme) => {
    const text = TEXT[theme];
    const palette = PALETTE[theme];
    const parts: string[] = [];
    let y = 6;
    const legend: Piece[] = [];
    const legendEntry = (drawing: string, words: string) => legend.push(iconPiece(drawing, 14, 12), textPiece(words, { size: 12, fill: text.muted }, 4));
    // Only the marks the grid shows.
    const marks = gridMarks(entries);
    if (marks.has('everyGroup')) legendEntry(statusIcon('ok', theme, true), 'every group approved');
    if (marks.has('ok')) legendEntry(statusIcon('ok', theme, false), 'approved');
    if (marks.has('part')) legendEntry(statusIcon('part', theme, false), 'partly approved');
    if (marks.has('stale')) legendEntry(statusIcon('stale', theme, false), 'stale');
    if (marks.has('wait')) legendEntry(statusIcon('wait', theme, false), 'needs review');
    if (marks.has('merged')) legendEntry(MERGE_ICON(palette.merged), 'merged');
    if (marks.has('noFiles')) legend.push(textPiece('— no files for that owner', { size: 12, fill: text.muted }, 12));
    const legendLine = flow(legend, 0, width, y, 22);
    parts.push(legendLine.svg);
    y = legendLine.bottom + 12;

    const thisPr = flow(
      [textPiece(`This PR · ${ordinal(position + 1)} (#${model.number})`, { size: 14, fill: text.fg, bold: true }), textPiece(summaryOf(model), { size: 13, fill: text.muted }, 10)],
      0,
      width,
      y,
      24,
    );
    parts.push(thisPr.svg);
    y = thisPr.bottom + 4;
    if (isEveryGroupApproved(model)) {
      const drawn = banner(theme, y + 4, width);
      parts.push(drawn.svg);
      y += drawn.height + 4;
    }
    return svgDocument(width, y + 2, `This PR · ${ordinal(position + 1)} (#${model.number})`, parts.join(''));
  };
  return { title, rows, after: both(after, `This PR · ${ordinal(position + 1)} (#${model.number}): ${summaryOf(model)}.`) };
}

const KIND_WORDS: Record<Kind, string> = { ok: 'approved', part: 'partly approved', stale: 'stale', wait: 'needs review' };

/** The width an owner group's headline is drawn at: it sits in a table cell, after a disclosure marker. */
export const ROW_WIDTH = 700;

/**
 * An owner group's headline, the clickable summary of its row: status pill, owners in bold
 * monospace, the size with +/− in green and red, and who reviews right-aligned and muted. Who
 * reviews moves under the rest when the two would meet.
 */
export function rowDrawing(group: GroupView, who: string): Drawing {
  const additions = group.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = group.files.reduce((sum, file) => sum + file.deletions, 0);
  const size = `${plural(group.files.length, 'file')}`;
  const draw = (theme: Theme) => {
    const text = TEXT[theme];
    const left: Piece[] = [pillPiece((x, top) => statusPill(group.kind, theme, { x, y: top }), 0)];
    group.owners.forEach((owner, ownerIndex) => {
      if (ownerIndex > 0) left.push(textPiece('or', { size: 13, fill: text.muted }, 6));
      left.push(textPiece(owner, { size: 13, fill: text.fg, bold: true, mono: true }, 8));
    });
    left.push(textPiece(`${size} ·`, { size: 13, fill: text.muted }, 8));
    left.push(textPiece(`+${additions}`, { size: 13, fill: text.add }, 5));
    left.push(textPiece(`−${deletions}`, { size: 13, fill: text.del }, 5));
    const leftWidth = left.reduce((sum, piece, index) => sum + piece.width + (index === 0 ? 0 : (piece.gap ?? 6)), 0);
    const whoWidth = Math.ceil(textWidth(who, 13));
    const headline = flow(left, 0, ROW_WIDTH, 0, 26);
    const sharesLine = leftWidth + 16 + whoWidth <= ROW_WIDTH && headline.bottom <= 26;
    const whoMiddle = sharesLine ? 13 : headline.bottom + 11;
    const height = sharesLine ? 26 : headline.bottom + 22;
    const whoText = !who ? '' : `<text x="${ROW_WIDTH}" y="${whoMiddle + 4.7}" text-anchor="end" font-family="${SANS}" font-size="13" fill="${text.muted}" textLength="${Math.min(whoWidth, ROW_WIDTH)}" lengthAdjust="spacing">${escapeXml(who)}</text>`;
    return svgDocument(ROW_WIDTH, height, `${group.owners.join(' or ')}`, headline.svg + whoText);
  };
  const label = { ok: 'Approved', part: 'Partly approved', stale: 'Stale', wait: 'Needs review' }[group.kind];
  return both(draw, [label, group.owners.join(' or '), size, `+${additions} −${deletions}`, who].filter(Boolean).join(' · '));
}

/**
 * One file of a group: icon, its label (folders muted, the name in link blue), +/−. Its
 * own picture, to sit inside a link to the file.
 */
export function fileDrawing(file: GroupView['files'][number], label?: FileLabel): Drawing {
  const folders = label?.folders ?? '';
  const name = label ? label.name : file.path;
  const draw = (theme: Theme) => {
    const text = TEXT[theme];
    const pieces: Piece[] = [iconPiece(FILE_ICON(text.muted), 15, 0)];
    if (folders) pieces.push(textPiece(folders, { size: 12, fill: text.muted, mono: true }, 5));
    pieces.push(textPiece(name, { size: 12, fill: PALETTE[theme].accent, mono: true }, folders ? 0 : 5));
    pieces.push(textPiece(`+${file.additions}`, { size: 12, fill: text.add }, 8), textPiece(`−${file.deletions}`, { size: 12, fill: text.del }, 4));
    const line = flow(pieces, 1, 10_000, 0, 22);
    const width = 1 + pieces.reduce((sum, piece, index) => sum + piece.width + (index === 0 ? 0 : (piece.gap ?? 6)), 0) + 2;
    return svgDocument(width, 22, file.path, line.svg);
  };
  return both(draw, `${file.path} +${file.additions} −${file.deletions}`);
}

/** A pill with words, on its own: the per-file "changed since" and "unresolved" marks. */
export function pillDrawing(words: string, tone: Tone, iconKind: IconKind): Drawing {
  return both((theme) => {
    const shape = pill(words, tone, iconKind, theme);
    return svgDocument(shape.width, 20, words, shape.svg);
  }, words);
}

/** The foot of the map: files no rule owns, and what the map is. */
export function footDrawing(input: MapImageInput): Drawing {
  const { model } = input;
  const words = 'Advisory only: merging is still gated by CODEOWNERS';
  const unowned = model.unownedFiles.length
    ? `No code owner: ${model.unownedFiles.slice(0, 6).map((file) => file.path).join(', ')}${model.unownedFiles.length > 6 ? ` and ${model.unownedFiles.length - 6} more` : ''}`
    : null;
  const draw = (theme: Theme) => {
    const text = TEXT[theme];
    const parts: string[] = [];
    let y = 0;
    if (unowned) {
      const line = flow([textPiece(unowned, { size: 12, fill: text.muted })], 0, MAP_WIDTH, y, 20);
      parts.push(line.svg);
      y = line.bottom;
    }
    const foot = flow([textPiece(words, { size: 12, fill: text.muted })], 0, MAP_WIDTH, y, 20);
    parts.push(foot.svg);
    return svgDocument(MAP_WIDTH, foot.bottom + 2, words, parts.join(''));
  };
  return both(draw, unowned ? `${unowned}. ${words}` : words);
}

