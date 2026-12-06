import { parse } from 'yaml';
import type { Kind } from './model.js';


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

export interface Config {
  /** The map in the pull request's description, at its top or bottom. */
  prDescription: { enabled: boolean; placement: 'top' | 'bottom' };
  /**
   * The map in a comment of its own. `bump`: post a changed map anew, deleting the old comment, so
   * it stays the latest; a new comment notifies everyone watching the pull request, an edit nobody.
   */
  comment: { enabled: boolean; bump: boolean };
  /** Post a short comment when an owner group's approval goes stale: something GitHub does not show. */
  notes: boolean;
  /** Mention the one person who can still approve an owner group, when there is just one. */
  mentionLoneMembers: boolean;
  /** Team members, lower-case team key to logins: for tokens that cannot read the org's teams. */
  teams: Record<string, string[]>;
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
  prDescription: { enabled: true, placement: 'bottom' },
  comment: { enabled: false, bump: false },
  notes: true,
  mentionLoneMembers: true,
  teams: {},
  glyphs: DEFAULT_GLYPHS,
  pills: {},
  fileIcon: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse `.github/turfwar.yml`. Unknown or malformed keys fall back to defaults, with a warning. The
 * pictures (glyphs, pills, file icon) are not configurable: they come from `defaults`.
 */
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

  const config: Config = { ...defaults, glyphs: { ...defaults.glyphs }, pills: { ...defaults.pills }, teams: {} };
  for (const [key, value] of Object.entries(parsedYaml)) {
    switch (key) {
      case 'pr_description': {
        if (!isRecord(value)) {
          warnings.push('pr_description must be a mapping: enabled, placement');
          break;
        }
        const prDescription = { ...config.prDescription };
        for (const [field, fieldValue] of Object.entries(value)) {
          if (field === 'enabled' && typeof fieldValue === 'boolean') prDescription.enabled = fieldValue;
          else if (field === 'placement' && (fieldValue === 'top' || fieldValue === 'bottom')) prDescription.placement = fieldValue;
          else warnings.push(`pr_description.${field}: expected enabled (true or false) or placement (top or bottom)`);
        }
        config.prDescription = prDescription;
        break;
      }
      case 'comment': {
        if (!isRecord(value)) {
          warnings.push('comment must be a mapping: enabled, bump');
          break;
        }
        const comment = { ...config.comment };
        for (const [field, fieldValue] of Object.entries(value)) {
          if ((field === 'enabled' || field === 'bump') && typeof fieldValue === 'boolean') comment[field] = fieldValue;
          else warnings.push(`comment.${field}: expected enabled or bump, true or false`);
        }
        config.comment = comment;
        break;
      }
      case 'mention_lone_members':
        if (typeof value === 'boolean') config.mentionLoneMembers = value;
        else warnings.push('mention_lone_members must be true or false');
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
      default:
        warnings.push(`unknown config key ${key}`);
    }
  }
  if (!config.prDescription.enabled && !config.comment.enabled) {
    // The map is also turfwar's memory (the stack, the last statuses): it has to live somewhere.
    warnings.push('pr_description and comment are both disabled: the map stays in the description');
    config.prDescription = { ...config.prDescription, enabled: true };
  }
  return { config, warnings };
}


