import { describe, expect, it } from 'bun:test';
import { parseConfig } from '../src/config.js';

describe('where the map goes', () => {
  it.each([
    ['nothing said: the bottom of the description', '', { enabled: true, placement: 'bottom' }, { enabled: false, bump: false }, 0],
    ['the top of the description', 'pr_description:\n  placement: top\n', { enabled: true, placement: 'top' }, { enabled: false, bump: false }, 0],
    [
      'a comment alone, reposted',
      'pr_description:\n  enabled: false\ncomment:\n  enabled: true\n  bump: true\n',
      { enabled: false, placement: 'bottom' },
      { enabled: true, bump: true },
      0,
    ],
    ['both', 'comment:\n  enabled: true\n', { enabled: true, placement: 'bottom' }, { enabled: true, bump: false }, 0],
    [
      'neither: the description, with a warning, since the map is also the memory',
      'pr_description:\n  enabled: false\n',
      { enabled: true, placement: 'bottom' },
      { enabled: false, bump: false },
      1,
    ],
    ['a field it does not know: a warning, the rest kept', 'pr_description:\n  placement: middle\n', { enabled: true, placement: 'bottom' }, { enabled: false, bump: false }, 1],
    ['not a mapping: a warning', 'comment: yes\n', { enabled: true, placement: 'bottom' }, { enabled: false, bump: false }, 1],
  ] as const)('%s', (_name, text, prDescription, comment, warningCount) => {
    const { config, warnings } = parseConfig(text);
    expect(config.prDescription).toEqual(prDescription);
    expect(config.comment).toEqual(comment);
    expect(warnings).toHaveLength(warningCount);
  });
});
