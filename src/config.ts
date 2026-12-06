import { parse } from 'yaml';
import type { Kind } from './model.js';

export type LabelMode = 'teams' | 'all' | 'none';

/**
 * A status, `groupOk` for one owner group's approval (`ok` marks a whole pull request approved),
 * or a merged pull request in a stack's grid.
 */
export type GlyphName = Kind | 'groupOk' | 'merged';

/** What marks each status: an emoji, or the URL of an image (shown 16px high). */
export type Glyphs = Record<GlyphName, string>;

/** An image in two versions, picked by the reader's GitHub theme. */
export interface ThemedImage {
  light: string;
  dark: string;
}

export interface Placement {
  /** Where in the description, or null for not there. */
  description: 'top' | 'bottom' | null;
  comment: boolean;
}

const PLACES = ['pr:top', 'pr:bottom', 'comment'] as const;

/** `placement:` as a list (or one string) of `pr:top`, `pr:bottom` and `comment`; a warning when malformed. */
export function parsePlacement(value: unknown): Placement | string {
  const places = typeof value === 'string' ? [value] : value;
  const usage = 'placement must list pr:top or pr:bottom, comment, or both: e.g. [pr:bottom, comment]';
  if (!Array.isArray(places) || places.length === 0) return usage;
  if (!places.every((place): place is (typeof PLACES)[number] => (PLACES as readonly unknown[]).includes(place))) return usage;
  if (places.includes('pr:top') && places.includes('pr:bottom')) return 'placement takes pr:top or pr:bottom, not both';
  return {
    description: places.includes('pr:top') ? 'top' : places.includes('pr:bottom') ? 'bottom' : null,
    comment: places.includes('comment'),
  };
}

export interface Config {
  /** Which owner groups get a `needs:<name>` label while they owe a review. */
  labels: LabelMode;
  labelPrefix: string;
  /**
   * Where the map goes: at the top or the bottom of the pull request's description, in a comment of
   * its own (posted anew whenever the map changes, so that it stays the latest comment), or both.
   */
  placement: Placement;
  /**
   * Post a changed map comment anew, deleting the old one, so it stays the latest comment. A new
   * comment notifies everyone watching the pull request; an edit, the default, notifies nobody.
   */
  bumpComment: boolean;
  /** Post a short comment when an owner group's approval goes stale: something GitHub does not show. */
  notes: boolean;
  /** Mention the one person who can still approve an owner group, when there is just one. */
  mention: boolean;
  /** Team members, lower-case team key to logins: for tokens that cannot read the org's teams. */
  teams: Record<string, string[]>;
  /** Approvals an owner needs, lower-case owner or group key to a count (default 1). */
  require: Record<string, number>;
  glyphs: Glyphs;
  /** Status pills as pictures; without them a status is its glyph and its name. */
  pills: Partial<Record<Kind, ThemedImage>>;
  /** A small image before each file name. */
  fileIcon: string | null;
}

export const DEFAULT_GLYPHS: Glyphs = { ok: '🟢', groupOk: '✅', part: '🟡', stale: '🟠', wait: '⚪', merged: '🟣' };

/**
 * Defaults, with the images served from where the action itself lives (`assets/glyphs/` at the
 * action's ref) when it runs as a published action; emoji otherwise.
 */
export function defaultConfig(assetBaseUrl: string | null): Config {
  if (!assetBaseUrl) return DEFAULT_CONFIG;
  const image = (name: string) => `${assetBaseUrl}/${name}.svg`;
  const pill = (name: string) => ({ light: image(`pill-${name}-light`), dark: image(`pill-${name}-dark`) });
  return {
    ...DEFAULT_CONFIG,
    glyphs: {
      ok: image('approved'),
      part: image('partly-approved'),
      stale: image('stale'),
      wait: image('needs-review'),
      merged: image('merged'),
      groupOk: image('group-approved'),
    },
    pills: { ok: pill('approved'), part: pill('partly-approved'), stale: pill('stale'), wait: pill('needs-review') },
    fileIcon: image('file'),
  };
}

export const DEFAULT_CONFIG: Config = {
  labels: 'teams',
  labelPrefix: 'needs:',
  placement: { description: 'bottom', comment: false },
  bumpComment: false,
  notes: true,
  mention: true,
  teams: {},
  require: {},
  glyphs: DEFAULT_GLYPHS,
  pills: {},
  fileIcon: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parse `.github/turfwar.yml`. Unknown or malformed keys fall back to defaults, with a warning. */
export function parseConfig(
  text: string | null,
  defaults: Config = DEFAULT_CONFIG,
): { config: Config; warnings: string[] } {
  const warnings: string[] = [];
  if (!text) return { config: defaults, warnings };
  let parsedYaml: unknown;
  try {
    parsedYaml = parse(text);
  } catch (error) {
    return { config: defaults, warnings: [`config is not valid YAML: ${String(error)}`] };
  }
  if (parsedYaml === null || parsedYaml === undefined) return { config: defaults, warnings };
  if (!isRecord(parsedYaml)) return { config: defaults, warnings: ['config must be a mapping'] };

  const config: Config = { ...defaults, glyphs: { ...defaults.glyphs }, pills: { ...defaults.pills }, teams: {}, require: {} };
  for (const [key, value] of Object.entries(parsedYaml)) {
    switch (key) {
      case 'labels':
        if (value === 'teams' || value === 'all' || value === 'none') config.labels = value;
        else if (value === false) config.labels = 'none';
        else warnings.push('labels must be teams, all or none');
        break;
      case 'bump_comment':
        if (typeof value === 'boolean') config.bumpComment = value;
        else warnings.push('bump_comment must be true or false');
        break;
      case 'placement': {
        const placement = parsePlacement(value);
        if (typeof placement === 'string') warnings.push(placement);
        else config.placement = placement;
        break;
      }
      case 'label_prefix':
        if (typeof value === 'string' && value) config.labelPrefix = value;
        else warnings.push('label_prefix must be a non-empty string');
        break;
      case 'mention':
        if (typeof value === 'boolean') config.mention = value;
        else warnings.push('mention must be true or false');
        break;
      case 'notes':
        if (typeof value === 'boolean') config.notes = value;
        else warnings.push('notes must be true or false');
        break;
      case 'teams':
        if (!isRecord(value)) {
          warnings.push('teams must map a team to a list of logins');
          break;
        }
        for (const [team, members] of Object.entries(value)) {
          if (Array.isArray(members) && members.every((member) => typeof member === 'string'))
            config.teams[team.toLowerCase()] = members.map((member) => member.replace(/^@/, ''));
          else warnings.push(`teams.${team} must be a list of logins`);
        }
        break;
      case 'require':
        if (!isRecord(value)) {
          warnings.push('require must map an owner to a number of approvals');
          break;
        }
        for (const [owner, count] of Object.entries(value)) {
          if (typeof count === 'number' && Number.isInteger(count) && count >= 1)
            config.require[owner.toLowerCase()] = count;
          else warnings.push(`require.${owner} must be a whole number of at least 1`);
        }
        break;
      case 'glyphs':
        if (!isRecord(value)) {
          warnings.push('glyphs must map approved, partly_approved, stale and needs_review to emoji or URLs');
          break;
        }
        for (const [name, glyph] of Object.entries(value)) {
          const kind = GLYPH_NAMES[name];
          if (kind && typeof glyph === 'string' && glyph) config.glyphs[kind] = glyph;
          else warnings.push(`glyphs.${name} is not one of ${Object.keys(GLYPH_NAMES).join(', ')}`);
        }
        break;
      case 'pills':
        if (!isRecord(value)) {
          warnings.push('pills must map approved, partly_approved, stale and needs_review to an image URL or {light, dark}');
          break;
        }
        for (const [name, image] of Object.entries(value)) {
          const kind = PILL_NAMES[name];
          if (kind && typeof image === 'string' && image) config.pills[kind] = { light: image, dark: image };
          else if (kind && isRecord(image) && typeof image.light === 'string' && typeof image.dark === 'string')
            config.pills[kind] = { light: image.light, dark: image.dark };
          else warnings.push(`pills.${name} must be one of ${Object.keys(PILL_NAMES).join(', ')}, with a URL or {light, dark}`);
        }
        break;
      case 'file_icon':
        if (typeof value === 'string' && value) config.fileIcon = value;
        else warnings.push('file_icon must be an image URL');
        break;
      default:
        warnings.push(`unknown config key ${key}`);
    }
  }
  return { config, warnings };
}

const PILL_NAMES: Record<string, Kind> = {
  approved: 'ok',
  partly_approved: 'part',
  stale: 'stale',
  needs_review: 'wait',
};

const GLYPH_NAMES: Record<string, GlyphName> = { ...PILL_NAMES, group_approved: 'groupOk', merged: 'merged' };

/** Approvals a group needs: its own entry, else the most any of its owners asks for, else 1. */
export function requiredApprovals(config: Config, groupKey: string): number {
  const own = config.require[groupKey.toLowerCase()];
  if (own) return own;
  const perOwner = groupKey
    .split(' ')
    .map((owner) => config.require[owner.toLowerCase()] ?? 1);
  return Math.max(1, ...perOwner);
}
