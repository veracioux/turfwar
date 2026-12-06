import { describe, expect, it } from 'bun:test';
import { parseCodeowners } from '../src/codeowners.js';
import {
  type GroupStatus,
  type PrData,
  type Review,
  type Settings,
  buildModel,
  levelOf,
  nextToLand,
  ordinal,
  relativeRef,
  transitions,
} from '../src/model.js';

const CODEOWNERS = parseCodeowners(
  [
    '*                    @acme/platform',
    '/services/checkout/  @acme/payments',
    '/config/secrets/     @acme/security',
    '/docs/               @dana @acme/docs',
    '/vendor/',
  ].join('\n'),
  '.github/CODEOWNERS',
  'main',
);

const MEMBERS: Record<string, string[] | null> = {
  '@acme/platform': ['ravi', 'mei'],
  '@acme/payments': ['kim', 'luis'],
  '@acme/security': ['sam', 'noor'],
  '@acme/docs': null,
};

const SETTINGS: Settings = {
  required: (key) => (key === '@acme/security' ? 2 : 1),
  membersOf: (key) => MEMBERS[key] ?? null,
};

const C1 = 'c1'.padEnd(40, '1');
const C2 = 'c2'.padEnd(40, '2');
const C3 = 'c3'.padEnd(40, '3');
const GONE = 'ff'.padEnd(40, 'f');

let clock = 0;
const review = (user: string, state: Review['state'], commitId: string, onBehalfOf: string[] = []): Review => ({
  user,
  state,
  commitId,
  submittedAt: `2026-12-06T10:${String(clock++).padStart(2, '0')}:00Z`,
  onBehalfOf,
});

function pr(overrides: Partial<PrData> = {}): PrData {
  return {
    number: 7,
    title: 'Rate limit checkout',
    headSha: C3,
    commits: [C1, C2, C3],
    files: [
      { path: 'services/checkout/handler.go', additions: 18, deletions: 6 },
      { path: 'services/checkout/limit.go', additions: 142, deletions: 0 },
      { path: 'pkg/bucket.go', additions: 96, deletions: 0 },
      { path: 'config/secrets/redis.yaml', additions: 4, deletions: 0 },
      { path: 'docs/runbook.md', additions: 22, deletions: 3 },
      { path: 'vendor/lib.go', additions: 1, deletions: 1 },
    ],
    reviews: [],
    unresolvedByPath: {},
    changedSince: {},
    ...overrides,
  };
}

const SOLO_CODEOWNERS = parseCodeowners(
  ['/a/  @dana', '/b/  @acme/solo', '/c/  @acme/pair', '/d/  @acme/security', '/e/  @acme/payments', '/f/  @acme/docs'].join('\n'),
  '.github/CODEOWNERS',
  'main',
);
const SOLO_SETTINGS: Settings = {
  required: (key) => (key === '@acme/security' ? 2 : 1),
  membersOf: (key) => ({ ...MEMBERS, '@acme/solo': ['lee'], '@acme/pair': ['pat', 'kai'] })[key] ?? null,
};
const soleOf = (path: string, reviews: Review[] = [], author = 'pat') =>
  buildModel(
    pr({ author, files: [{ path, additions: 1, deletions: 0 }], reviews }),
    SOLO_CODEOWNERS,
    SOLO_SETTINGS,
  ).groups[0]?.soleReviewer;

describe('the one person who can move a group on', () => {
  it.each([
    ['a person is the owner', 'a/x', [], 'dana'],
    ['a team of one', 'b/x', [], 'lee'],
    ['a team of two with the author in it', 'c/x', [], 'kai'],
    ['the last member left for a required approval', 'd/x', [review('sam', 'APPROVED', C3)], 'noor'],
    ['an approval gone stale, with one person who can give it', 'a/x', [review('dana', 'APPROVED', C1)], 'dana'],
    ['nobody once the group is approved', 'a/x', [review('dana', 'APPROVED', C3)], null],
    ['nobody when two can', 'e/x', [], null],
    ['nobody when a team cannot be read', 'f/x', [], null],
  ] as const)('%s', (_name, path, reviews, expected) => {
    expect(soleOf(path, [...reviews], 'pat')).toBe(expected);
  });

  it('never counts the author as a reviewer', () => {
    const view = buildModel(pr({ author: 'kim' }), CODEOWNERS, SETTINGS).groups.find((candidate) => candidate.key === '@acme/payments');
    expect(view?.reviewers).toEqual(['luis']);
  });
});

const group = (data: PrData, key: string) => {
  const found = buildModel(data, CODEOWNERS, SETTINGS).groups.find((candidate) => candidate.key === key);
  if (!found) throw new Error(`no group ${key}`);
  return found;
};

describe('owner groups', () => {
  it('groups files by the owners of the rule that claims them; an ownerless rule leaves a file unowned', () => {
    const model = buildModel(pr(), CODEOWNERS, SETTINGS);
    expect(model.groups.map((candidate) => [candidate.key, candidate.files.map((file) => file.path)])).toEqual([
      ['@acme/payments', ['services/checkout/handler.go', 'services/checkout/limit.go']],
      ['@acme/platform', ['pkg/bucket.go']],
      ['@acme/security', ['config/secrets/redis.yaml']],
      ['@dana @acme/docs', ['docs/runbook.md']],
    ]);
    expect(model.unownedFiles.map((file) => file.path)).toEqual(['vendor/lib.go']);
  });

  it('without a CODEOWNERS file every file is unowned', () => {
    const model = buildModel(pr(), null, SETTINGS);
    expect(model.groups).toEqual([]);
    expect(model.unownedFiles).toHaveLength(6);
  });
});

describe('group status', () => {
  const cases: [string, Partial<PrData>, string, GroupStatus][] = [
    ['no review', {}, '@acme/payments', { kind: 'wait', have: 0, need: 1 }],
    ['a member approves the head', { reviews: [review('kim', 'APPROVED', C3)] }, '@acme/payments', { kind: 'ok', have: 1, need: 1 }],
    ['a non-member approves', { reviews: [review('ravi', 'APPROVED', C3)] }, '@acme/payments', { kind: 'wait', have: 0, need: 1 }],
    [
      'an older approval whose files are untouched',
      { reviews: [review('kim', 'APPROVED', C1)], changedSince: { [C1]: { 'pkg/bucket.go': null } } },
      '@acme/payments',
      { kind: 'ok', have: 1, need: 1 },
    ],
    [
      'an older approval whose files changed',
      {
        reviews: [review('kim', 'APPROVED', C1)],
        changedSince: { [C1]: { 'services/checkout/handler.go': { additions: 4, deletions: 2 } } },
      },
      '@acme/payments',
      { kind: 'stale', have: 0, need: 1 },
    ],
    [
      'an approval from before a force-push, files untouched',
      { reviews: [review('kim', 'APPROVED', GONE)], changedSince: { [GONE]: {} } },
      '@acme/payments',
      { kind: 'ok', have: 1, need: 1 },
    ],
    [
      'an approval whose commit could not be checked',
      { reviews: [review('kim', 'APPROVED', GONE)] },
      '@acme/payments',
      { kind: 'stale', have: 0, need: 1 },
    ],
    ['one of two required approvals', { reviews: [review('sam', 'APPROVED', C3)] }, '@acme/security', { kind: 'part', have: 1, need: 2 }],
    [
      'both required approvals',
      { reviews: [review('sam', 'APPROVED', C3), review('noor', 'APPROVED', C3)] },
      '@acme/security',
      { kind: 'ok', have: 2, need: 2 },
    ],
    [
      'a later change request replaces an approval',
      { reviews: [review('kim', 'APPROVED', C2), review('kim', 'CHANGES_REQUESTED', C3)] },
      '@acme/payments',
      { kind: 'wait', have: 0, need: 1 },
    ],
    [
      'a later comment does not',
      { reviews: [review('kim', 'APPROVED', C3), review('kim', 'COMMENTED', C3)] },
      '@acme/payments',
      { kind: 'ok', have: 1, need: 1 },
    ],
    ['a dismissed approval', { reviews: [review('kim', 'DISMISSED', C3)] }, '@acme/payments', { kind: 'wait', have: 0, need: 1 }],
    [
      'either owner of a rule can approve its files',
      { reviews: [review('dana', 'APPROVED', C3)] },
      '@dana @acme/docs',
      { kind: 'ok', have: 1, need: 1 },
    ],
    [
      'GitHub says the review was on behalf of a team whose members are unknown',
      { reviews: [review('zoe', 'APPROVED', C3, ['@acme/docs'])] },
      '@dana @acme/docs',
      { kind: 'ok', have: 1, need: 1 },
    ],
    ['logins match case-insensitively', { reviews: [review('KIM', 'APPROVED', C3)] }, '@acme/payments', { kind: 'ok', have: 1, need: 1 }],
  ];
  for (const [name, overrides, key, expected] of cases) {
    it(name, () => {
      const { kind, have, need } = group(pr(overrides), key);
      expect({ kind, have, need }).toEqual(expected);
    });
  }

  it('marks the files a stale approval no longer covers, and only those', () => {
    const view = group(
      pr({
        reviews: [review('kim', 'APPROVED', C2)],
        changedSince: { [C2]: { 'services/checkout/handler.go': { additions: 4, deletions: 2 }, 'pkg/bucket.go': null } },
      }),
      '@acme/payments',
    );
    expect(view.files.map((file) => [file.path, file.changeSinceApproval])).toEqual([
      ['services/checkout/handler.go', { by: 'kim', since: 'HEAD~1', sha: C2, isInBranch: true, stats: { additions: 4, deletions: 2 } }],
      ['services/checkout/limit.go', null],
    ]);
  });

  it('records a change request and teams whose members it could not read', () => {
    expect(group(pr({ reviews: [review('luis', 'CHANGES_REQUESTED', C3)] }), '@acme/payments').changesRequestedBy).toEqual(['luis']);
    expect(group(pr(), '@dana @acme/docs').teamsWithUnknownMembers).toEqual(['@acme/docs']);
    expect(group(pr(), '@acme/payments').teamsWithUnknownMembers).toEqual([]);
  });

  it('counts unresolved threads per file', () => {
    const view = group(pr({ unresolvedByPath: { 'services/checkout/limit.go': 2 } }), '@acme/payments');
    expect(view.files.map((file) => file.unresolvedThreads)).toEqual([0, 2]);
  });
});

describe('describeGroup', () => {
  it('names who can still approve, in the mockup\'s words', async () => {
    const { allOf, describeGroup, eitherOf } = await import('../src/render.js');
    expect(describeGroup(group(pr(), '@acme/payments'))).toBe('needs review from kim or luis');
    expect(describeGroup(group(pr({ reviews: [review('sam', 'APPROVED', C3)] }), '@acme/security'))).toBe(
      'sam approved · 1 more from noor',
    );
    expect(describeGroup(group(pr(), '@dana @acme/docs'))).toBe('needs review from dana');
    expect(eitherOf(['a', 'b', 'c'])).toBe('a, b or c');
    expect(eitherOf(['a', 'b', 'c', 'd', 'e', 'f'])).toBe('a, b, c or 3 others');
    expect(allOf(['a', 'b'])).toBe('a and b');
    expect(allOf(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c and 2 others');
  });
});

describe('relativeRef', () => {
  it.each([
    [C3, 'HEAD'],
    [C2, 'HEAD~1'],
    [C1, 'HEAD~2'],
    [GONE, 'fffffff (before a force-push)'],
  ])('%s → %s', (sha, expected) => {
    expect(relativeRef(sha, C3, [C1, C2, C3])).toBe(expected);
  });
});

describe('stacks', () => {
  it.each([
    [1, '1st'],
    [2, '2nd'],
    [3, '3rd'],
    [4, '4th'],
    [11, '11th'],
    [12, '12th'],
    [13, '13th'],
    [21, '21st'],
    [22, '22nd'],
    [101, '101st'],
    [111, '111th'],
  ])('ordinal(%i) = %s', (position, expected) => {
    expect(ordinal(position)).toBe(expected);
  });

  it('levels a pull request by its groups', () => {
    const ok = { kind: 'ok', have: 1, need: 1 } as const;
    const wait = { kind: 'wait', have: 0, need: 1 } as const;
    const stale = { kind: 'stale', have: 0, need: 1 } as const;
    expect(levelOf({ a: ok, b: ok })).toBe('full');
    expect(levelOf({})).toBe('full');
    expect(levelOf({ a: ok, b: wait })).toBe('part');
    expect(levelOf({ a: stale, b: wait })).toBe('part');
    expect(levelOf({ a: wait })).toBe('none');
  });

  it('names the lowest open pull request, what blocks it, and how many sit on it', () => {
    const next = nextToLand([
      { number: 1, title: 'one', state: 'merged', statuses: {} },
      { number: 2, title: 'two', state: 'open', statuses: { a: { kind: 'ok', have: 1, need: 1 }, b: { kind: 'part', have: 1, need: 2 } } },
      { number: 3, title: 'three', state: 'open', statuses: {} },
    ]);
    expect(next?.entry.number).toBe(2);
    expect(next?.position).toBe(2);
    expect(next?.blockers).toEqual([{ key: 'b', status: { kind: 'part', have: 1, need: 2 } }]);
    expect(next?.above).toBe(1);
    expect(nextToLand([{ number: 1, title: 'one', state: 'merged', statuses: {} }])).toBeNull();
  });
});

describe('transitions', () => {
  it('lists the groups whose status changed, appeared or went away', () => {
    const ok = { kind: 'ok', have: 1, need: 1 } as const;
    const wait = { kind: 'wait', have: 0, need: 1 } as const;
    expect(transitions({ a: wait, b: ok, gone: wait }, { a: ok, b: ok, fresh: wait })).toEqual([
      { key: 'a', from: wait, to: ok },
      { key: 'fresh', from: null, to: wait },
      { key: 'gone', from: wait, to: null },
    ]);
    expect(transitions({ a: { kind: 'part', have: 1, need: 3 } }, { a: { kind: 'part', have: 2, need: 3 } })).toHaveLength(1);
  });
});
