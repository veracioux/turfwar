import { parse } from 'yaml';
import type { Kind } from './model.js';

export type LabelMode = 'teams' | 'all' | 'none';

/** What marks each status: an emoji, or the URL of an image (shown 16px high). */
export type Glyphs = Record<Kind, string>;

/** An image in two versions, picked by the reader's GitHub theme. */
export interface ThemedImage {
  light: string;
  dark: string;
}

export interface Config {
  /** Which owner groups get a `needs:<name>` label while they owe a review. */
  labels: LabelMode;
  labelPrefix: string;
  /** Post a short comment whenever an owner group's status changes. */
  notes: boolean;
  /** Team members, lower-case team key to logins: for tokens that cannot read the org's teams. */
  teams: Record<string, string[]>;
  /** Approvals an owner needs, lower-case owner or group key to a count (default 1). */
  require: Record<string, number>;
  glyphs: Glyphs;
  /**
   * A link to one owner group's slice of the pull request in another tool.
   * `{owner}`, `{repo}`, `{number}` and `{owners}` are filled in, URL-encoded.
   */
  sliceLink: string | null;
  sliceLinkLabel: string;
  /** Status pills as pictures; without them a status is its glyph and its name. */
  pills: Partial<Record<Kind, ThemedImage>>;
  /** Marks an approval given before a force-push that still covers its files. */
  carriedPill: ThemedImage | null;
  /** A small image before each file name. */
  fileIcon: string | null;
}

export const DEFAULT_GLYPHS: Glyphs = { ok: '🟢', part: '🟡', stale: '🟠', wait: '⚪' };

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
    glyphs: { ok: image('approved'), part: image('partly-approved'), stale: image('stale'), wait: image('needs-review') },
    pills: { ok: pill('approved'), part: pill('partly-approved'), stale: pill('stale'), wait: pill('needs-review') },
    fileIcon: image('file'),
    carriedPill: pill('carried'),
  };
}

export const DEFAULT_CONFIG: Config = {
  labels: 'teams',
  labelPrefix: 'needs:',
  notes: true,
  teams: {},
  require: {},
  glyphs: DEFAULT_GLYPHS,
  sliceLink: null,
  sliceLinkLabel: 'Review this slice ↗',
  pills: {},
  fileIcon: null,
  carriedPill: null,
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
      case 'label_prefix':
        if (typeof value === 'string' && value) config.labelPrefix = value;
        else warnings.push('label_prefix must be a non-empty string');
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
      case 'slice_link':
        if (typeof value === 'string' && value) config.sliceLink = value;
        else warnings.push('slice_link must be a URL template');
        break;
      case 'pills':
        if (!isRecord(value)) {
          warnings.push('pills must map approved, partly_approved, stale and needs_review to an image URL or {light, dark}');
          break;
        }
        for (const [name, image] of Object.entries(value)) {
          const kind = GLYPH_NAMES[name];
          if (kind && typeof image === 'string' && image) config.pills[kind] = { light: image, dark: image };
          else if (kind && isRecord(image) && typeof image.light === 'string' && typeof image.dark === 'string')
            config.pills[kind] = { light: image.light, dark: image.dark };
          else warnings.push(`pills.${name} must be one of ${Object.keys(GLYPH_NAMES).join(', ')}, with a URL or {light, dark}`);
        }
        break;
      case 'carried_pill':
        if (typeof value === 'string' && value) config.carriedPill = { light: value, dark: value };
        else if (isRecord(value) && typeof value.light === 'string' && typeof value.dark === 'string')
          config.carriedPill = { light: value.light, dark: value.dark };
        else warnings.push('carried_pill must be an image URL or {light, dark}');
        break;
      case 'file_icon':
        if (typeof value === 'string' && value) config.fileIcon = value;
        else warnings.push('file_icon must be an image URL');
        break;
      case 'slice_link_label':
        if (typeof value === 'string' && value) config.sliceLinkLabel = value;
        else warnings.push('slice_link_label must be a non-empty string');
        break;
      default:
        warnings.push(`unknown config key ${key}`);
    }
  }
  return { config, warnings };
}

const GLYPH_NAMES: Record<string, Kind> = {
  approved: 'ok',
  partly_approved: 'part',
  stale: 'stale',
  needs_review: 'wait',
};

/** Approvals a group needs: its own entry, else the most any of its owners asks for, else 1. */
export function requiredApprovals(config: Config, groupKey: string): number {
  const own = config.require[groupKey.toLowerCase()];
  if (own) return own;
  const perOwner = groupKey
    .split(' ')
    .map((owner) => config.require[owner.toLowerCase()] ?? 1);
  return Math.max(1, ...perOwner);
}
