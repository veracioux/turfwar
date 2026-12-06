/**
 * Markdown for the map section of a pull request's description, and for the change notes.
 *
 * Only what GitHub renders in a description: tables, `<details>`, `<code>`, `<sub>`, and images.
 * Reviewers' logins are written without `@`: a description edit then notifies nobody.
 */
import { createHash } from 'node:crypto';
import type { Config, GlyphName, ThemedImage } from './config.js';
import { type IconKind, type Tone, pillSvg, rowSvg } from './drawing.js';
import type { ImageSink } from './images.js';
import {
  type GroupStatus,
  type GroupView,
  type Kind,
  type Level,
  type PrModel,
  type StackEntry,
  type Transition,
  levelOf,
  nextToLand,
  ordinal,
  stackRows,
} from './model.js';

export const START_MARKER = '<!-- turfwar:start -->';
export const END_MARKER = '<!-- turfwar:end -->';
export const NOTE_MARKER = '<!-- turfwar:note -->';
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
   * Where generated images go, when the action may publish them: owner rows, and the pills whose
   * words change, drawn as the mockup draws them. Without one, the map is Markdown alone.
   */
  images?: ImageSink | null;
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
export function eitherOf(names: readonly string[]): string {
  if (names.length > 4) return `${names.slice(0, 3).join(', ')} or ${names.length - 3} others`;
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

export function describeGroup(group: GroupView): string {
  const fresh = group.approvals.filter((approval) => approval.fresh);
  const names = (list: readonly { user: string }[]) => list.map((approval) => approval.user).join(', ');
  const approvedBy = new Set(fresh.map((approval) => approval.user.toLowerCase()));
  const others = group.reviewers.filter((reviewer) => !approvedBy.has(reviewer.toLowerCase()));
  switch (group.kind) {
    case 'ok': {
      const latestFresh = fresh[fresh.length - 1];
      const at = !latestFresh || latestFresh.approvedAt === 'HEAD'
        ? 'at HEAD'
        : latestFresh.isCarried
          ? 'before a force-push'
          : `at ${latestFresh.approvedAt}, untouched since`;
      return group.need > 1 ? `${group.have} of ${group.need} approvals: ${names(fresh)}` : `approved by ${names(fresh)} ${at}`;
    }
    case 'part': {
      const missing = group.need - group.have;
      const more = missing === 1 ? 'one more' : `${missing} more`;
      return `${group.have} of ${group.need} required approvals (${names(fresh)}); ${more}${others.length ? ` from ${eitherOf(others)}` : ' needed'}`;
    }
    case 'stale': {
      const latestApproval = group.approvals[group.approvals.length - 1];
      if (!latestApproval) return 'approval is out of date';
      return latestApproval.approvedAt.includes('force-push')
        ? `${latestApproval.user} approved before a force-push`
        : `${latestApproval.user} approved at ${latestApproval.approvedAt}, before the latest push`;
    }
    default:
      return group.reviewers.length > 0 ? `needs review from ${eitherOf(group.reviewers)}` : 'needs review';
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
  let line = `${icon}${link(fileUrl(context, model.number, file.path), `<samp>${escapeHtml(file.path)}</samp>`)} +${file.additions} −${file.deletions}`;
  if (file.changeSinceApproval) {
    const { by, since, sha, isInBranch, stats } = file.changeSinceApproval;
    const diff = isInBranch
      ? `${pullUrl(context, model.number)}/files/${sha}..${model.headSha}`
      : `${context.serverUrl}/${context.owner}/${context.repo}/compare/${sha}..${model.headSha}`;
    const counts = stats ? `+${stats.additions} −${stats.deletions}` : null;
    if (context.images) {
      // A picture cannot hold a link: the counts after the pill do, or a word when a force-push left none.
      const words = `changed since ${by} approved at ${since}`;
      line += ` · ${drawnPill(context.images, words, 'warn', 'stale')} ${link(diff, counts ?? 'diff')}`;
    } else {
      // The change itself links to its diff: the line counts, or the word when a force-push left none.
      const changed = counts ? 'changed' : link(diff, 'changed');
      line += ` · ${glyph(config, 'stale')} ${changed} since ${escapeHtml(by)} approved at ${escapeHtml(since)}`;
      if (counts) line += `: ${link(diff, counts)}`;
    }
  }
  if (file.unresolvedThreads > 0) {
    const words = `${file.unresolvedThreads} unresolved`;
    line += ` · ${context.images ? drawnPill(context.images, words, 'warn', 'comment') : `💬 ${words}`}`;
  }
  return line;
}

/**
 * The mockup's owner rows: one bordered box per group, its status, owners, size and who reviews on
 * one line, its files below. One cell per row keeps GitHub from drawing lines between columns, and
 * one `<tbody>` per group keeps it from striping every second row.
 */
function groupsTable(model: PrModel, context: RenderContext): string {
  const { config } = context;
  const rows: string[] = ['<table>'];
  for (const group of model.groups) {
    const additions = group.files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = group.files.reduce((sum, file) => sum + file.deletions, 0);
    const count = group.files.length;
    const status = [statusPill(config, group.kind)];
    const owners = group.owners.map((owner) => `<b>${ownerHtml(owner)}</b>`).join(' or ');
    const size = `${count}&nbsp;file${count === 1 ? '' : 's'}&nbsp;·&nbsp;+${additions}&nbsp;−${deletions}`;
    const facts = [escapeHtml(describeGroup(group))];
    if (group.changesRequestedBy.length > 0) facts.push(`changes requested by ${escapeHtml(group.changesRequestedBy.join(', '))}`);
    const markdownHeadline = `${[...status, owners].join('&nbsp;')} · ${size} · ${facts.join(' · ')}`;
    const headline = context.images
      ? drawnRow(context.images, {
          kind: group.kind,
          owners: group.owners,
          fileCount: count,
          additions,
          deletions,
          who: [describeGroup(group), ...(group.changesRequestedBy.length ? [`changes requested by ${group.changesRequestedBy.join(', ')}`] : [])].join(' · '),
        })
      : markdownHeadline;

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

/** A pill whose words change, drawn for both themes and published with the map. */
function drawnPill(images: ImageSink, words: string, tone: Tone, iconKind: IconKind): string {
  return images.picture(
    pillSvg(words, tone, iconKind, 'light'),
    pillSvg(words, tone, iconKind, 'dark'),
    words,
    'height="20" align="absmiddle"',
  );
}

/** An owner group's headline as the mockup draws it, for both themes. */
function drawnRow(images: ImageSink, row: Parameters<typeof rowSvg>[0]): string {
  const alt = `${KIND_LABEL[row.kind]} · ${row.owners.join(' or ')} · ${row.fileCount} file${row.fileCount === 1 ? '' : 's'} · +${row.additions} −${row.deletions} · ${row.who}`;
  return images.picture(rowSvg(row, 'light'), rowSvg(row, 'dark'), alt);
}

function stackSection(model: PrModel, entries: readonly StackEntry[], context: RenderContext): string {
  const { config } = context;
  const label = (entry: StackEntry) => `${ordinal(entries.indexOf(entry) + 1)} (#${entry.number})`;
  const titleAttribute = (entry: StackEntry) => entry.title.replace(/["|]/g, (char) => (char === '"' ? "'" : '/'));
  const link = (entry: StackEntry) => `[${label(entry)}](${pullUrl(context, entry.number)} "${titleAttribute(entry)}")`;
  const lines = ['#### Stack', ''];

  const landing = nextToLand(entries);
  if (landing) {
    const { entry, blockers, above } = landing;
    const level = levelOf(entry.statuses);
    const plainBlockers = blockers
      .map(({ key, status }) => key.split(' ').join(' or ') + (status.kind === 'stale' ? ' (stale)' : status.kind === 'part' ? ` (${status.have} of ${status.need})` : ''))
      .join(', ');
    const state = context.images
      ? blockers.length === 0
        ? drawnPill(context.images, 'ready to merge', 'ok', 'approved')
        : drawnPill(context.images, `needs review from ${plainBlockers}`, 'neutral', level === 'part' ? 'partly-approved' : 'needs-review')
      : blockers.length === 0
        ? `${glyph(config, 'ok')} ready to merge`
        : `${glyph(config, LEVEL_KIND[level])} needs review from ${blockers
            .map(({ key, status }) => {
              const owners = ownerKeyHtml(key);
              const note = status.kind === 'stale' ? ' (stale)' : status.kind === 'part' ? ` (${status.have} of ${status.need})` : '';
              return owners + note;
            })
            .join(', ')}`;
    const stacked = above > 0 ? ` · ${above} PR${above === 1 ? '' : 's'} stacked on it` : '';
    lines.push(`**Next to land:** ${link(entry)} ${escapeHtml(entry.title)} · ${state}${stacked}`, '');
  } else {
    lines.push(`${glyph(config, 'ok')} Every pull request in the stack has merged.`, '');
  }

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
    `<sub>${glyph(config, 'ok')} every group approved · ${glyph(config, 'groupOk')} approved · ${glyph(config, 'part')} partly approved · ${glyph(config, 'stale')} stale · ${glyph(config, 'wait')} needs review${entries.some((entry) => entry.state === 'merged') ? ` · ${glyph(config, 'merged')} merged` : ''} · — no files for that owner</sub>`,
  );
  return lines.join('\n');
}

function encodeState(state: MapState): string {
  // An HTML comment ends at `--`; JSON can spell the dash as an escape instead.
  return JSON.stringify(state).replace(/--/g, '-\\u002d');
}

export function renderMap(model: PrModel, state: MapState, context: RenderContext): string {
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
    `<sub>last updated ${formatTime(context.now)} by turfwar · head \`${shortSha(model.headSha)}\`</sub>`,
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
    '<sub>Recomputed on every push, review and restack · advisory only, merging is still gated by CODEOWNERS</sub>',
    `<!-- turfwar:state ${encodeState(state)} -->`,
    END_MARKER,
  );
  return lines.join('\n');
}

/** Put the map into a description, replacing an earlier one and leaving the author's text alone. */
export function spliceMap(body: string | null, block: string): string {
  const text = body ?? '';
  if (BLOCK_PATTERN.test(text)) return text.replace(BLOCK_PATTERN, () => block);
  return text.trim() ? `${text.trimEnd()}\n\n${block}` : block;
}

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

export function renderNote(model: PrModel, changes: readonly Transition[], config: Config): string {
  const groups = new Map(model.groups.map((group) => [group.key, group]));
  const isEveryGroupApproved = model.groups.length > 0 && model.groups.every((group) => group.kind === 'ok');
  const headline = isEveryGroupApproved
    ? `${glyph(config, 'ok')} **Every owner group approved**`
    : '**Owner review status changed**';
  const lines = [NOTE_MARKER, headline, ''];
  for (const change of changes) {
    const owners = ownerKeyHtml(change.key);
    const group = groups.get(change.key);
    if (!change.to || !group) {
      lines.push(`- ${owners}: no longer owns a file in this pull request`);
      continue;
    }
    let text = describeGroup(group);
    if (group.kind === 'stale') {
      const changed = group.files.filter((file) => file.changeSinceApproval).map((file) => `\`${file.path}\``);
      if (changed.length > 0) text += `: ${changed.join(', ')}`;
    }
    lines.push(`- ${groupGlyph(config, group.kind)} ${KIND_LABEL[group.kind]} · ${owners}: ${escapeHtml(text)}`);
  }
  lines.push('', `<sub>At \`${shortSha(model.headSha)}\` · the full map is in the description</sub>`);
  return lines.join('\n');
}
