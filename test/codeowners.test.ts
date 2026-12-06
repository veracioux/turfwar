import { describe, expect, it } from 'bun:test';
import {
  type CodeownersFile,
  attributeOwnership,
  codeownerKey,
  codeownersPatternDirectory,
  matchesCodeownersPattern,
  ownersOf,
  parseCodeowners,
} from '../src/codeowners.js';

const parse = (text: string): CodeownersFile =>
  parseCodeowners(text, '.github/CODEOWNERS', 'abc123');

const ownerKeysFor = (file: CodeownersFile, path: string) =>
  (ownersOf(file, path)?.owners ?? []).map(codeownerKey);

describe('parseCodeowners', () => {
  it('reads patterns, owners and line numbers', () => {
    const file = parse(['* @acme/platform', '', '/docs/ @writer  @acme/docs-team'].join('\n'));
    expect(file.rules).toEqual([
      { lineNumber: 1, pattern: '*', owners: [{ kind: 'team', org: 'acme', slug: 'platform' }] },
      {
        lineNumber: 3,
        pattern: '/docs/',
        owners: [
          { kind: 'user', login: 'writer' },
          { kind: 'team', org: 'acme', slug: 'docs-team' },
        ],
      },
    ]);
  });

  it('drops comments, whole-line and trailing', () => {
    const file = parse(['# the catch-all must stay first', '* @dana # everything else'].join('\n'));
    expect(file.rules).toEqual([
      { lineNumber: 2, pattern: '*', owners: [{ kind: 'user', login: 'dana' }] },
    ]);
  });

  it('keeps an escaped hash in a pattern', () => {
    expect(parse('src/\\#odd/* @dana').rules[0]?.pattern).toBe('src/\\#odd/*');
  });

  it('takes an escaped space as part of the pattern', () => {
    const file = parse('src/my\\ dir/* @dana');
    expect(file.rules[0]?.pattern).toBe('src/my\\ dir/*');
    expect(file.rules[0]?.owners).toEqual([{ kind: 'user', login: 'dana' }]);
  });

  it('accepts email owners and rejects malformed ones', () => {
    const file = parse('* dana@example.com not-an-owner @');
    expect(file.rules[0]?.owners).toEqual([{ kind: 'email', email: 'dana@example.com' }]);
  });

  it('records a pattern with no owners as a real rule, not noise', () => {
    const file = parse(['* @acme/platform', '/generated/'].join('\n'));
    expect(file.rules).toHaveLength(2);
    expect(file.rules[1]?.owners).toEqual([]);
  });

  it('records section headers as unparsed rather than mistaking them for rules', () => {
    const file = parse(['[Platform]', '^[Security][2] @acme/sec', '* @dana'].join('\n'));
    expect(file.rules.map((rule) => rule.pattern)).toEqual(['*']);
    expect(file.unparsedLines.map((line) => line.lineNumber)).toEqual([1, 2]);
  });

  it('carries the path and ref it was read at', () => {
    const file = parse('* @dana');
    expect(file).toMatchObject({ path: '.github/CODEOWNERS', ref: 'abc123' });
  });

  it('handles CRLF line endings', () => {
    expect(parse('* @dana\r\n/docs/ @writer\r\n').rules).toHaveLength(2);
  });
});

describe('matchesCodeownersPattern', () => {
  // Each case is a GitHub-documented example, or the boundary beside one.
  const cases: [pattern: string, path: string, matches: boolean][] = [
    // A bare wildcard owns the repo.
    ['*', 'README.md', true],
    ['*', 'src/deep/nested/file.ts', true],

    // No slash in the pattern: matches at any depth.
    ['*.ts', 'index.ts', true],
    ['*.ts', 'src/lib/index.ts', true],
    ['*.ts', 'src/index.tsx', false],
    ['build', 'build', true],
    ['build', 'build/output.js', true],
    ['build', 'apps/web/build/output.js', true],
    ['build', 'rebuild/output.js', false],
    ['build', 'apps/rebuild', false],

    // A leading slash anchors at the repo root.
    ['/build', 'build/output.js', true],
    ['/build', 'apps/build/output.js', false],
    ['/build/logs/', 'build/logs/today.txt', true],
    ['/build/logs/', 'build/logs', false],
    ['/build/logs/', 'apps/build/logs/today.txt', false],

    // A trailing slash sweeps the subtree and does not anchor.
    ['apps/', 'apps/web/main.ts', true],
    ['apps/', 'services/apps/web/main.ts', true],
    ['apps/', 'apps', false],

    // An interior slash anchors even without a leading one.
    ['docs/getting-started.md', 'docs/getting-started.md', true],
    ['docs/getting-started.md', 'guide/docs/getting-started.md', false],

    // `docs/*` is the counter-example to gitignore's subtree semantics.
    ['docs/*', 'docs/getting-started.md', true],
    ['docs/*', 'docs/build-app/troubleshooting.md', false],
    ['docs/**', 'docs/build-app/troubleshooting.md', true],
    ['docs/**', 'docs/getting-started.md', true],

    // `**` crosses separators; `*` does not.
    ['**/logs', 'logs/today.txt', true],
    ['**/logs', 'build/logs/today.txt', true],
    ['apps/*/main.ts', 'apps/web/main.ts', true],
    ['apps/*/main.ts', 'apps/web/nested/main.ts', false],
    ['a/**/b', 'a/b', true],
    ['a/**/b', 'a/x/y/b', true],

    // `?` is exactly one non-separator character.
    ['src/v?.ts', 'src/v1.ts', true],
    ['src/v?.ts', 'src/v10.ts', false],
    ['src/v?.ts', 'src/v/1.ts', false],

    // A dot in a pattern is a literal dot, not "any character".
    ['/a.b', 'axb', false],
  ];

  for (const [pattern, path, matches] of cases) {
    it(`${matches ? 'matches' : 'does not match'} ${pattern} against ${path}`, () => {
      expect(matchesCodeownersPattern(path, pattern)).toBe(matches);
    });
  }
});

describe('ownersOf', () => {
  // A catch-all first, then the narrow rules that override it.
  const file = parse(
    [
      '# Last match wins, so the catch-all must stay first.',
      '* @acme/platform',
      '/.github/CODEOWNERS @acme/governance',
      '/.github/workflows/validate.yml @acme/governance',
      '/docs/ @writer',
      '/generated/',
    ].join('\n'),
  );

  it('gives the catch-all where nothing narrower matches', () => {
    expect(ownerKeysFor(file, 'src/index.ts')).toEqual(['@acme/platform']);
  });

  it('lets the LAST matching rule win, not the first', () => {
    expect(ownerKeysFor(file, '.github/workflows/validate.yml')).toEqual(['@acme/governance']);
    expect(ownerKeysFor(file, '.github/CODEOWNERS')).toEqual(['@acme/governance']);
  });

  it('does not let a narrow rule claim a sibling it does not match', () => {
    expect(ownerKeysFor(file, '.github/workflows/other.yml')).toEqual(['@acme/platform']);
  });

  it('treats an owner-less rule as a deliberate unassignment, overriding the catch-all', () => {
    expect(ownersOf(file, 'generated/schema.ts')?.owners).toEqual([]);
  });

  it('names the line that did the work', () => {
    expect(ownersOf(file, 'docs/intro.md')?.lineNumber).toBe(5);
  });

  it('returns null when no rule matches at all', () => {
    expect(ownersOf(parse('/docs/ @writer'), 'src/index.ts')).toBeNull();
  });
});

describe('attributeOwnership', () => {
  const file = parse(['* @acme/platform', '/docs/ @writer', '/generated/'].join('\n'));

  it('maps each path to its rule, groups paths by owner and collects the unowned', () => {
    const attribution = attributeOwnership(file, [
      'src/index.ts',
      'src/util.ts',
      'docs/intro.md',
      'generated/schema.ts',
    ]);

    expect(attribution.ruleByPath.get('docs/intro.md')?.pattern).toBe('/docs/');
    expect(attribution.pathsByOwner.get('@acme/platform')).toEqual(['src/index.ts', 'src/util.ts']);
    expect(attribution.pathsByOwner.get('@writer')).toEqual(['docs/intro.md']);
    expect(attribution.unownedPaths).toEqual(['generated/schema.ts']);
  });

  it('counts a path no rule matches as unowned, with a null rule', () => {
    const attribution = attributeOwnership(parse('/docs/ @writer'), ['src/index.ts']);
    expect(attribution.ruleByPath.get('src/index.ts')).toBeNull();
    expect(attribution.unownedPaths).toEqual(['src/index.ts']);
  });

  it('is empty, not broken, for a file with no rules', () => {
    const attribution = attributeOwnership(parse('# nothing here'), ['src/index.ts']);
    expect(attribution.pathsByOwner.size).toBe(0);
    expect(attribution.unownedPaths).toEqual(['src/index.ts']);
  });
});

describe('codeownerKey', () => {
  it('prints each owner kind the way CODEOWNERS spells it', () => {
    expect(codeownerKey({ kind: 'user', login: 'dana' })).toBe('@dana');
    expect(codeownerKey({ kind: 'team', org: 'acme', slug: 'platform' })).toBe('@acme/platform');
    expect(codeownerKey({ kind: 'email', email: 'dana@example.com' })).toBe('dana@example.com');
  });
});

describe('codeownersPatternDirectory', () => {
  const cases: [pattern: string, directory: string][] = [
    ['/apps/api/', 'apps/api/'],
    ['apps/api/', 'apps/api/'],
    ['/apps/api/billing.ts', 'apps/api/'],
    ['/apps/api', 'apps/'],
    ['apps/*/src/', 'apps/'],
    ['apps/ap*/', 'apps/'],
    ['docs/**/*.md', 'docs/'],
    ['src/my\\ dir/', 'src/'],
    ['*', ''],
    ['*.ts', ''],
    ['**/build/', ''],
    ['build', ''],
    ['/build', ''],
  ];

  it.each(cases)('%s → %j', (pattern, directory) => {
    expect(codeownersPatternDirectory(pattern)).toBe(directory);
  });
});
