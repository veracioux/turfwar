/**
 * Markdown for the map section of a pull request's description, and for the change notes.
 *
 * Only what GitHub renders in a description: tables, `<details>`, `<code>`, `<sub>`, and images.
 * Reviewers' logins are written without `@`: a description edit then notifies nobody.
 */
import { createHash } from 'node:crypto';
import type { Config, GlyphName, ThemedImage } from './config.js';
import type { ImageSink } from './images.js';
import { type PathLabel, fishSegment, fitPathLabel } from './pathLabel.js';
import { type Drawing, MAP_WIDTH, fileDrawing, footDrawing, headDrawing, pillDrawing, rowDrawing, stackDrawing } from './mapImage.js';
import {
  type GridMark,
  gridMarks,
  type GroupStatus,
  type GroupView,
  type Kind,
  type Level,
  type PrModel,
  type StackEntry,
  levelOf,
  ordinal,
  stackRows,
} from './model.js';

export const START_MARKER = '<!-- turfwar:start -->';
export const END_MARKER = '<!-- turfwar:end -->';
export const NOTE_MARKER = '<!-- turfwar:note -->';
/** Characters a file's label may take: room for its counts and pills on the same line. */
export const FILE_LABEL_CHARS = 40;
/** A file's label as the map shows it: its folders (muted, each ending in `/`) and its name. */
export interface FileLabel {
  folders: string;
  name: string;
}
/** A path, labeled and fitted to {@link FILE_LABEL_CHARS}. */
export type FitPath = (path: string) => FileLabel;

/**
 * The file's path label ({@link pathLabeler}), fitted to `budget` characters. When it is longer than
 * that, {@link fitPathLabel} drops folders from the front behind `…/` — the label's root-most folder too, though it is the one
 * that tells the file apart from another of the same name. Here the folders between it and the name
 * shrink to their first letters first (`s/checkout/w/s/c/limits/index.ts`); only when that is still
 * too long does its `…/` take over.
 */
export function fitFileLabel(label: PathLabel, budget: number): FileLabel {
  const fitted = fitPathLabel(label, null, budget);
  const join = (folders: readonly string[]) => folders.map((folder) => `${folder}/`).join('');
  if (!fitted.elided) return { folders: join([...fitted.fished.map(fishSegment), ...fitted.spelled]), name: fitted.name };
  const own = label.shownSegments.slice(0, -1);
  const folders = [...label.omittedFolders.map(fishSegment), ...own];
  const length = () => [...join(folders)].length + [...fitted.name].length;
  for (let index = label.omittedFolders.length + 1; index < folders.length && length() > budget; index++)
    folders[index] = fishSegment(folders[index] as string);
  if (own.length > 0 && length() <= budget) return { folders: join(folders), name: fitted.name };
  return { folders: `…/${join([...fitted.fished.map(fishSegment), ...fitted.spelled])}`, name: fitted.name };
}

/**
 * Owner groups in the order they need attention: stale first (GitHub still shows the approval, and
 * only the changed files need another look), then needs review, partly approved, approved. Ties
 * keep CODEOWNERS order, so rows do not move between runs that change nothing.
 */
const ATTENTION: Record<Kind, number> = { stale: 0, wait: 1, part: 2, ok: 3 };
export const byAttention = (groups: readonly GroupView[]): GroupView[] =>
  [...groups].sort((a, b) => ATTENTION[a.kind] - ATTENTION[b.kind]);


/** Where turfwar lives: the caption under each map links to it. */
export const PROJECT_URL = 'https://github.com/veracioux/turfwar';
const BLOCK_PATTERN = /<!-- turfwar:start -->[\s\S]*?<!-- turfwar:end -->/;
const STATE_PATTERN = /<!-- turfwar:state (\{[\s\S]*?\}) -->/;
const UPDATED_PATTERN = /last updated \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/;

/** What the map remembers between runs, kept in the description beside it. */
export interface MapState {
  v: 1;
  head: string;
  /** Every pull request the stack has held, bottom first: merged ones stay in place. */
  stack: number[];
  statuses: Record<string, GroupStatus>;
}

export interface RenderContext {
  owner: string;
  repo: string;
  /** `https://github.com`, or the server's own address. */
  serverUrl: string;
  config: Config;
  /** The stack this pull request sits in, bottom first; null when it is on its own. */
  stack: readonly StackEntry[] | null;
  now: Date;
  /**
   * Where generated images go, when the action may publish them: the whole map is then one drawing
   * of the design, its links beside it. Without one, the map is Markdown alone.
   */
  images?: ImageSink | null;
  /** How to label a file; without it, its whole path. */
  fitPath?: FitPath;
}

export const KIND_LABEL: Record<Kind, string> = {
  ok: 'Approved',
  part: 'Partly approved',
  stale: 'Stale',
  wait: 'Needs review',
};

const LEVEL_KIND: Record<Level, Kind> = { full: 'ok', part: 'part', none: 'wait' };

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const GLYPH_LABEL: Record<GlyphName, string> = { ...KIND_LABEL, groupOk: 'Approved', merged: 'Merged' };

/** One owner group's status: an approval is the outline thumb, leaving the solid one to a whole pull request. */
const groupGlyph = (config: Config, kind: Kind) => glyph(config, kind === 'ok' ? 'groupOk' : kind);

export function glyph(config: Config, name: GlyphName): string {
  const value = config.glyphs[name];
  return /^https?:\/\//.test(value)
    ? `<img src="${escapeHtml(value)}" alt="${GLYPH_LABEL[name]}" height="16" align="absmiddle">`
    : value;
}

/**
 * An owner in monospace. The `@` sits in its own element: GitHub links `@name` in a single text
 * node as a mention, and a mention notifies.
 */
export const ownerHtml = (owner: string) =>
  owner.startsWith('@') ? `<samp><span>@</span>${escapeHtml(owner.slice(1))}</samp>` : `<samp>${escapeHtml(owner)}</samp>`;
const ownerKeyHtml = (key: string) => key.split(' ').map(ownerHtml).join(' or ');
const shortSha = (sha: string) => sha.slice(0, 7);

export function pullUrl(context: RenderContext, number: number): string {
  return `${context.serverUrl}/${context.owner}/${context.repo}/pull/${number}`;
}

/** GitHub's anchor for one file in the "Files changed" tab. */
export function fileUrl(context: RenderContext, number: number, path: string): string {
  const anchor = createHash('sha256').update(path).digest('hex');
  return `${pullUrl(context, number)}/files#diff-${anchor}`;
}

function formatTime(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** One line on where a group stands and who put it there. */
/** `a`, `a or b`, `a, b or c`, and past four names `a, b, c or 3 others`. */
export const eitherOf = (names: readonly string[]) => listOf(names, 'or');
/** `a`, `a and b`, `a, b and c`, and past four names `a, b, c and 3 others`. */
export const allOf = (names: readonly string[]) => listOf(names, 'and');

function listOf(names: readonly string[], conjunction: 'or' | 'and'): string {
  if (names.length > 4) return `${names.slice(0, 3).join(', ')} ${conjunction} ${names.length - 3} others`;
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${conjunction} ${names[names.length - 1]}`;
}

/** A username in the description or a comment: `@login` in code, which GitHub never links or notifies. */
export const userHtml = (login: string) => `<code>@${escapeHtml(login)}</code>`;
/** A username in a picture or its alt text. */
export const userText = (login: string) => `@${login}`;

/**
 * One line on where a group stands and who put it there, each person written by `user`. With
 * `mention`, the one person who can still move the group on ({@link GroupView.soleReviewer}) is
 * written `@login` instead: GitHub links it and tells them. Only `user` escapes anything: the rest
 * is words, refs and SHAs.
 */
export function describeGroup(
  group: GroupView,
  {
    mention = false,
    user = userText,
    isSoleNamedApart = false,
  }: {
    mention?: boolean;
    user?: (login: string) => string;
    /** The one person who can still approve is named next to this line (`Waiting on @x`): leave them out. */
    isSoleNamedApart?: boolean;
  } = {},
): string {
  const sole = group.soleReviewer;
  const leaveOutSole = isSoleNamedApart && sole !== null;
  const name = (login: string) => (mention && sole && login.toLowerCase() === sole.toLowerCase() ? `@${escapeHtml(login)}` : user(login));
  const fresh = group.approvals.filter((approval) => approval.fresh);
  const approvedBy = new Set(fresh.map((approval) => approval.user.toLowerCase()));
  const others = group.reviewers.filter((reviewer) => !approvedBy.has(reviewer.toLowerCase()));
  switch (group.kind) {
    case 'ok': {
      const latestFresh = fresh[fresh.length - 1];
      const at = !latestFresh || latestFresh.approvedAt === 'HEAD'
        ? ' at HEAD'
        : latestFresh.isCarried
          ? ''
          : ` at ${latestFresh.approvedAt}, untouched since`;
      const approvers = allOf(fresh.map((approval) => name(approval.user)));
      return group.need > 1 ? `approved by ${approvers}` : `approved by ${approvers}${at}`;
    }
    case 'part': {
      // `sam approved · 1 more from noor`: who is in, and how many more from whom.
      const more = `${group.need - group.have} more`;
      if (leaveOutSole) return `${allOf(fresh.map((approval) => name(approval.user)))} approved · ${more}`;
      return `${allOf(fresh.map((approval) => name(approval.user)))} approved · ${others.length ? `${more} from ${eitherOf(others.map(name))}` : `${more} needed`}`;
    }
    case 'stale': {
      const latestApproval = group.approvals[group.approvals.length - 1];
      if (!latestApproval) return 'approval is out of date';
      const approved = `${name(latestApproval.user)} approved at ${latestApproval.approvedAt}`;
      // The one who can approve again is someone else: name them too.
      return mention && sole && sole.toLowerCase() !== latestApproval.user.toLowerCase() ? `${approved} · again from ${name(sole)}` : approved;
    }
    default:
      if (leaveOutSole) return '';
      return group.reviewers.length > 0 ? `needs review from ${eitherOf(group.reviewers.map(name))}` : 'needs review';
  }
}

/** The status as the mockup's pill (light and dark pictures), or glyph and word without pictures. */
export function statusPill(config: Config, kind: Kind): string {
  const pill = config.pills[kind];
  if (!pill) return `${glyph(config, kind)} <b>${KIND_LABEL[kind]}</b>`;
  return themedPicture(pill, KIND_LABEL[kind]);
}

const themedPicture = (image: ThemedImage, alt: string) =>
  `<picture><source media="(prefers-color-scheme: dark)" srcset="${escapeHtml(image.dark)}"><img src="${escapeHtml(image.light)}" alt="${escapeHtml(alt)}" height="20" align="absmiddle"></picture>`;

const link = (href: string, text: string) => `<a href="${escapeHtml(href)}">${text}</a>`;

function fileLine(file: GroupView['files'][number], model: PrModel, context: RenderContext): string {
  const { config } = context;
  const icon = config.fileIcon ? `<img src="${escapeHtml(config.fileIcon)}" alt="" height="14" align="absmiddle"> ` : '';
  const fitted = context.fitPath?.(file.path);
  const shown = fitted ? `${fitted.folders}${fitted.name}` : file.path;
  const tooltip = shown === file.path ? '' : ` title="${escapeHtml(file.path)}"`;
  let line = `${icon}<a href="${escapeHtml(fileUrl(context, model.number, file.path))}"${tooltip}><samp>${escapeHtml(shown)}</samp></a> ${lineCounts(file.additions, file.deletions)}`;
  if (file.changeSinceApproval) {
    const { since, sha, isInBranch, stats } = file.changeSinceApproval;
    const diff = isInBranch
      ? `${pullUrl(context, model.number)}/files/${sha}..${model.headSha}`
      : `${context.serverUrl}/${context.owner}/${context.repo}/compare/${sha}..${model.headSha}`;
    const counts = stats ? `+${stats.additions} −${stats.deletions}` : null;
    // The change itself links to its diff: the line counts, or the word when a force-push left none.
    const changed = counts ? 'changed' : link(diff, 'changed');
    // Who approved is in the group's headline; the file says only since when.
    line += ` · ${glyph(config, 'stale')} ${changed} since ${escapeHtml(since)}`;
    if (counts) line += `: ${link(diff, counts)}`;
  }
  if (file.unresolvedThreads > 0) {
    const words = `${file.unresolvedThreads} unresolved`;
    line += ` · 💬 ${file.firstUnresolvedUrl ? link(file.firstUnresolvedUrl, words) : words}`;
  }
  return line;
}

/**
 * The mockup's owner rows: one bordered box per group, its status, owners, size and who reviews on
 * one line, its files below. One cell per row keeps GitHub from drawing lines between columns, and
 * one `<tbody>` per group keeps it from striping every second row.
 */
/**
 * `+N −M` in the diff's green and red. GitHub's Markdown keeps no colour but its math's: `\color`
 * inside `$…$`. One colour for both themes, picked to read on either.
 */
export function lineCounts(additions: number, deletions: number): string {
  return `$\\color{#2da44e}{\\textsf{+${additions}}}$ $\\color{#e5534b}{\\textsf{−${deletions}}}$`;
}

function groupsTable(model: PrModel, context: RenderContext): string {
  const { config } = context;
  const rows: string[] = ['<table>'];
  for (const group of byAttention(model.groups)) {
    const additions = group.files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = group.files.reduce((sum, file) => sum + file.deletions, 0);
    const count = group.files.length;
    const status = [statusPill(config, group.kind)];
    const owners = group.owners.map((owner) => `<b>${ownerHtml(owner)}</b>`).join(' or ');
    // GitHub's math needs plain spaces around it: `&nbsp;$…$` stays source.
    const size = `${count}&nbsp;file${count === 1 ? '' : 's'}&nbsp;· ${lineCounts(additions, deletions)}`;
    const facts = [describeGroup(group, { mention: config.mentionLoneMembers, user: userHtml })];
    if (group.changesRequestedBy.length > 0) facts.push(`changes requested by ${group.changesRequestedBy.map(userHtml).join(', ')}`);
    const headline = `${[...status, owners].join('&nbsp;')} · ${size} · ${facts.join(' · ')}`;

    const summary = count === 1 ? '1 file' : `${count} files`;
    const files = group.files.map((file) => fileLine(file, model, context)).join('<br>');
    const unknownTeams =
      group.teamsWithUnknownMembers.length > 0
        ? `<br><sub>Can't read the members of ${group.teamsWithUnknownMembers.map(ownerHtml).join(', ')}: list them under <code>teams:</code> in the turfwar config, or give the action a token that can read the organization's teams.</sub>`
        : '';
    rows.push(
      `<tbody><tr><td>${headline}${unknownTeams}<details${group.kind === 'ok' ? '' : ' open'}><summary>${summary}</summary>${files}</details></td></tr></tbody>`,
    );
  }
  rows.push('</table>');
  return rows.join('\n');
}

/** The grid's legend: only the marks it shows. */
function legendOf(marks: ReadonlySet<GridMark>, config: Config): string {
  const entries: [GridMark, string][] = [
    ['everyGroup', `${glyph(config, 'ok')} every group approved`],
    ['ok', `${glyph(config, 'groupOk')} approved`],
    ['part', `${glyph(config, 'part')} partly approved`],
    ['stale', `${glyph(config, 'stale')} stale`],
    ['wait', `${glyph(config, 'wait')} needs review`],
    ['merged', `${glyph(config, 'merged')} merged`],
    ['noFiles', '— no files for that owner'],
  ];
  return entries.filter(([mark]) => marks.has(mark)).map(([, words]) => words).join(' · ');
}

function stackSection(model: PrModel, entries: readonly StackEntry[], context: RenderContext): string {
  const { config } = context;
  const label = (entry: StackEntry) => `${ordinal(entries.indexOf(entry) + 1)} (#${entry.number})`;
  const titleAttribute = (entry: StackEntry) => entry.title.replace(/["|]/g, (char) => (char === '"' ? "'" : '/'));
  const link = (entry: StackEntry) => `[${label(entry)}](${pullUrl(context, entry.number)} "${titleAttribute(entry)}")`;
  const lines = ['#### Stack', ''];

  const header = entries.map((entry) => {
    const mark = entry.state === 'merged' ? glyph(config, 'merged') : glyph(config, LEVEL_KIND[levelOf(entry.statuses)]);
    const text = `${mark} ${link(entry)}`;
    return entry.number === model.number ? `${text} (this PR)` : text;
  });
  lines.push(`| Owner | ${header.join(' | ')} |`, `| --- |${' --- |'.repeat(entries.length)}`);
  for (const key of stackRows(entries)) {
    const cells = entries.map((entry) => {
      const status = entry.statuses[key];
      if (!status) return '—';
      return status.kind === 'part' ? `${glyph(config, 'part')} ${status.have}/${status.need}` : groupGlyph(config, status.kind);
    });
    const owners = ownerKeyHtml(key);
    lines.push(`| ${owners} | ${cells.join(' | ')} |`);
  }
  lines.push(
    '',
    `<sub>${legendOf(gridMarks(entries), config)}</sub>`,
  );
  return lines.join('\n');
}

function encodeState(state: MapState): string {
  // An HTML comment ends at `--`; JSON can spell the dash as an escape instead.
  return JSON.stringify(state).replace(/--/g, '-\\u002d');
}

/**
 * The map drawn as the design draws it, cut where it is clicked: each owner group's headline is the
 * summary of a `<details>` (click to fold its files), each file line sits in a link to its diff, the
 * "changed since" pill in a link to the diff since the approval, and the next pull request to land
 * links to it. A picture shown through `<img>` ignores clicks inside it; the cuts are the clicks.
 */
function renderMapImage(model: PrModel, state: MapState, context: RenderContext, images: ImageSink): string {
  const input = { model, stack: context.stack, describe: describeGroup };
  const picture = (drawing: Drawing, attributes = '') => images.picture(drawing.svg.light, drawing.svg.dark, drawing.alt, attributes);
  const wide = `width="${MAP_WIDTH}"`;
  const inline = 'height="20" align="absmiddle"';
  const diffUrl = (change: { sha: string; isInBranch: boolean }) =>
    change.isInBranch
      ? `${pullUrl(context, model.number)}/files/${change.sha}..${model.headSha}`
      : `${context.serverUrl}/${context.owner}/${context.repo}/compare/${change.sha}..${model.headSha}`;

  const lines = [START_MARKER, picture(headDrawing(input), wide)];
  const stack = stackDrawing(input);
  if (stack) {
    // The grid's rows one under another, flush (`align="top"` leaves no gap under a picture): each
    // other pull request's row links to it.
    const rows = stack.rows.map(({ drawing, number }) => {
      const drawn = picture(drawing, `${wide} align="top"`);
      return number === null ? drawn : `<a href="${pullUrl(context, number)}">${drawn}</a>`;
    });
    lines.push('', picture(stack.title, wide), '', `<p>${rows.join('<br>')}</p>`, '', picture(stack.after, wide));
  }

  if (model.groups.length > 0) {
    lines.push('', '<table>');
    for (const group of byAttention(model.groups)) {
      const who = [describeGroup(group, { isSoleNamedApart: context.config.mentionLoneMembers }), ...(group.changesRequestedBy.length ? [`changes requested by ${group.changesRequestedBy.map(userText).join(', ')}`] : [])]
        .filter(Boolean)
        .join(' · ');
      const files = group.files.map((file) => {
        let line = `<a href="${fileUrl(context, model.number, file.path)}">${picture(fileDrawing(file, context.fitPath?.(file.path)), 'height="22" align="absmiddle"')}</a>`;
        const change = file.changeSinceApproval;
        if (change) {
          const words = `changed since ${change.since}${change.stats ? `: +${change.stats.additions} −${change.stats.deletions}` : ''}`;
          line += ` <a href="${diffUrl(change)}">${picture(pillDrawing(words, 'warn', 'stale'), inline)}</a>`;
        }
        if (file.unresolvedThreads > 0) {
          const drawn = picture(pillDrawing(`${file.unresolvedThreads} unresolved`, 'warn', 'comment'), inline);
          line += ` ${file.firstUnresolvedUrl ? `<a href="${file.firstUnresolvedUrl}">${drawn}</a>` : drawn}`;
        }
        return line;
      });
      const unknownTeams =
        group.teamsWithUnknownMembers.length > 0
          ? `<br><sub>Can't read the members of ${group.teamsWithUnknownMembers.map(ownerHtml).join(', ')}: list them under <code>teams:</code> in the turfwar config, or give the action a token that can read the organization's teams.</sub>`
          : '';
      // A picture cannot mention anyone: the one person who can move the group on is named in text.
      // "Waiting on", not "only … can approve": others may have approved already.
      const sole = context.config.mentionLoneMembers && group.soleReviewer ? [`<sub>Waiting on @${escapeHtml(group.soleReviewer)}</sub>`] : [];
      lines.push(
        `<tbody><tr><td><details${group.kind === 'ok' ? '' : ' open'}><summary>${picture(rowDrawing(group, who), 'align="absmiddle"')}</summary>${[...sole, ...files].join('<br>')}${unknownTeams}</details></td></tr></tbody>`,
      );
    }
    lines.push('</table>');
  }
  lines.push(
    '',
    picture(footDrawing(input), wide),
    '',
    `<sub>last updated ${formatTime(context.now)} by ${link(PROJECT_URL, 'turfwar')} · head \`${shortSha(model.headSha)}\`</sub>`,
    `<!-- turfwar:state ${encodeState(state)} -->`,
    END_MARKER,
  );
  return lines.join('\n');
}

export function renderMap(model: PrModel, state: MapState, context: RenderContext): string {
  if (context.images) return renderMapImage(model, state, context, context.images);
  const { config } = context;
  const groupCount = model.groups.length;
  const countOf = (kind: Kind) => model.groups.filter((group) => group.kind === kind).length;
  const level = levelOf(Object.fromEntries(model.groups.map((group) => [group.key, group])));
  const parts = [`${countOf('ok')} of ${groupCount} owner group${groupCount === 1 ? '' : 's'} approved`];
  if (countOf('part')) parts.push(`${countOf('part')} partly approved`);
  if (countOf('stale')) parts.push(`${countOf('stale')} stale`);
  if (countOf('wait')) parts.push(`${countOf('wait')} need${countOf('wait') === 1 ? 's' : ''} review`);

  const lines = [
    START_MARKER,
    '### Code-owner review map',
    `<sub>last updated ${formatTime(context.now)} by ${link(PROJECT_URL, 'turfwar')} · head \`${shortSha(model.headSha)}\`</sub>`,
    '',
  ];
  const summary =
    groupCount === 0 ? 'No file in this pull request has a code owner.' : `${glyph(config, LEVEL_KIND[level])} ${parts.join(' · ')}`;

  // A single pull request: the summary sits under the title. In a stack, under "This PR".
  const inStack = context.stack && context.stack.length > 1 ? context.stack : null;
  if (inStack) {
    const position = inStack.findIndex((entry) => entry.number === model.number);
    lines.push(stackSection(model, inStack, context), '', `#### This PR · ${ordinal(position + 1)} (#${model.number})`, '');
  }
  lines.push(summary, '');
  if (groupCount > 0 && countOf('ok') === groupCount)
    lines.push('> [!TIP]', '> Every owner group has approved the current head.', '');
  if (groupCount > 0) lines.push(groupsTable(model, context), '');
  if (model.unownedFiles.length > 0) {
    const shown = model.unownedFiles.slice(0, 10).map((file) => `\`${file.path}\``);
    const more = model.unownedFiles.length > 10 ? ` and ${model.unownedFiles.length - 10} more` : '';
    lines.push(`<sub>No code owner: ${shown.join(', ')}${more}</sub>`, '');
  }
  lines.push(
    '<sub>Advisory only: merging is still gated by CODEOWNERS</sub>',
    `<!-- turfwar:state ${encodeState(state)} -->`,
    END_MARKER,
  );
  return lines.join('\n');
}

/** Put the map into a description, replacing an earlier one and leaving the author's text alone. */
/**
 * The description with the map at its top or bottom. A map already there is replaced in place, and
 * so is one the author moved into the middle of their text; one at the other end (the config
 * changed) moves.
 */
export function spliceMap(body: string | null, block: string, where: 'top' | 'bottom' = 'bottom'): string {
  const text = body ?? '';
  const existing = text.match(BLOCK_PATTERN);
  if (existing) {
    const isFirst = text.slice(0, existing.index).trim() === '';
    const isLast = text.slice((existing.index ?? 0) + existing[0].length).trim() === '';
    const isAtOtherEnd = where === 'top' ? isLast && !isFirst : isFirst && !isLast;
    if (!isAtOtherEnd) return text.replace(BLOCK_PATTERN, () => block);
  }
  const rest = removeMap(text).trim();
  if (!rest) return block;
  return where === 'top' ? `${block}\n\n${rest}` : `${rest}\n\n${block}`;
}

/** A description with the map taken out: what is left when the map moves to a comment. */
export function removeMap(body: string): string {
  return body.replace(BLOCK_PATTERN, '').trimEnd();
}

/** Whether a description or comment holds a map. */
export const holdsMap = (text: string | null | undefined): boolean => BLOCK_PATTERN.test(text ?? '');

export function readState(body: string | null): MapState | null {
  const block = body?.match(BLOCK_PATTERN)?.[0];
  const json = block?.match(STATE_PATTERN)?.[1];
  if (!json) return null;
  try {
    const state = JSON.parse(json) as MapState;
    return state?.v === 1 && Array.isArray(state.stack) && typeof state.statuses === 'object' ? state : null;
  } catch {
    return null;
  }
}

/** Whether two descriptions differ in more than the map's timestamp. */
export function differsMeaningfully(a: string | null, b: string): boolean {
  return (a ?? '').replace(UPDATED_PATTERN, '') !== b.replace(UPDATED_PATTERN, '');
}

/** The hidden mark a note carries: the head it was written at, and one owner group it is about. */
export const noteMark = (head: string, groupKey: string) => `<!-- turfwar:note ${head} ${groupKey.replace(/--/g, '-\\u002d')} -->`;

/** A comment for the owner groups whose approvals no longer cover the head; marked so it is posted once. */
/** `mapIs`: where the reader finds the map from the note: `in the description`, `in the comment above`. */
export function renderNote(model: PrModel, staleGroups: readonly GroupView[], config: Config, mapIs: string): string {
  const marks = staleGroups.map((group) => noteMark(model.headSha, group.key));
  const lines = [NOTE_MARKER, ...marks, `**${staleGroups.length === 1 ? 'An approval no longer covers' : 'Approvals no longer cover'} the latest changes**`, ''];
  for (const group of staleGroups) {
    let text = describeGroup(group, { user: userHtml });
    const changed = group.files.filter((file) => file.changeSinceApproval).map((file) => `<code>${escapeHtml(file.path)}</code>`);
    if (changed.length > 0) text += `: ${changed.join(', ')}`;
    lines.push(`- ${groupGlyph(config, group.kind)} ${KIND_LABEL[group.kind]} · ${ownerKeyHtml(group.key)}: ${text}`);
  }
  lines.push('', `<sub>At \`${shortSha(model.headSha)}\` · the full map is ${mapIs}</sub>`);
  return lines.join('\n');
}
