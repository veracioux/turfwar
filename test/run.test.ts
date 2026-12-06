import { beforeEach, describe, expect, it } from 'bun:test';
import { targetsFor } from '../src/main.js';
import { readState } from '../src/render.js';
import { type RunOptions, chainOf, refresh } from '../src/run.js';
import type { IssueComment } from '../src/github.js';
import { FakeGitHub } from './fake-github.js';

const CODEOWNERS = [
  '*                  @acme/platform',
  '/services/         @acme/payments',
  '/config/secrets/   @acme/security',
  '/docs/             @dana',
].join('\n');

const CONFIG = 'notes: true';

const sha = (name: string) => name.padEnd(40, '0');

const warnings: string[] = [];
const OPTIONS: RunOptions = {
  owner: 'acme',
  repo: 'shop',
  serverUrl: 'https://github.com',
  configPath: '.github/turfwar.yml',
  dryRun: false,
  now: () => new Date('2026-12-06T12:00:00Z'),
  log: { info: () => {}, warning: (message) => warnings.push(message) },
};

let github: FakeGitHub;
let clock = 0;
const at = () => `2026-12-06T11:${String(clock++).padStart(2, '0')}:00Z`;

function repoWith(...branches: string[]) {
  for (const branch of branches)
    github.textByRef.set(branch, { '.github/CODEOWNERS': CODEOWNERS, '.github/turfwar.yml': CONFIG });
}

/** Give a commit's files blob ids; the same content string means the same blob. */
function tree(commit: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) github.blobs.set(`${commit}:${path}`, `blob-${content}`);
}

beforeEach(() => {
  github = new FakeGitHub();
  github.teams.set('@acme/platform', ['ravi', 'mei']);
  github.teams.set('@acme/payments', ['kim', 'luis']);
  github.teams.set('@acme/security', ['sam', 'noor']);
  warnings.length = 0;
  repoWith('main');
});

function singlePull() {
  const pull = github.addPull({
    number: 10,
    title: 'Checkout rate limit',
    headRef: 'feature',
    baseRef: 'main',
    headSha: sha('a1'),
    commits: [sha('a1')],
    body: 'Adds a token bucket.\n\nCloses #3.',
    files: [
      { path: 'services/checkout/handler.go', additions: 18, deletions: 6 },
      { path: 'pkg/bucket.go', additions: 96, deletions: 0 },
      { path: 'config/secrets/redis.yaml', additions: 4, deletions: 0 },
    ],
  });
  tree(sha('a1'), { 'services/checkout/handler.go': 'h1', 'pkg/bucket.go': 'b1', 'config/secrets/redis.yaml': 'r1' });
  return pull;
}

describe('one pull request', () => {
  it('writes the map under the author text, and posts no note the first time', async () => {
    const pull = singlePull();
    await refresh(github, [10], OPTIONS);
    expect(pull.body?.startsWith('Adds a token bucket.\n\nCloses #3.\n\n<!-- turfwar:start -->')).toBe(true);
    expect(pull.body).toContain('0 of 3 owner groups approved · 3 need review');
    expect(pull.body).toContain('by <a href="https://github.com/veracioux/turfwar">turfwar</a> · head `a100000`');
    expect(pull.body).toContain('needs review from <code>@kim</code> or <code>@luis</code>');
    expect(pull.body).not.toContain('#### This');
    expect(github.writes.filter((write) => write.kind === 'comment')).toEqual([]);
    // CODEOWNERS asks one approval of any owner: so does turfwar.
    expect(readState(pull.body)?.statuses['@acme/security']).toEqual({ kind: 'wait', have: 0, need: 1 });
  });

  it('keeps a description edit made while the run was reading: only the map changes', async () => {
    const pull = singlePull();
    // Another app appends a footer while turfwar is still loading reviews.
    const readReviews = github.getReviewsAndThreads.bind(github);
    github.getReviewsAndThreads = async (number) => {
      pull.body = `${pull.body}\n\n---\nA footer another app added`;
      return readReviews(number);
    };
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('Adds a token bucket.\n\nCloses #3.');
    expect(pull.body).toContain('A footer another app added');
    expect(pull.body).toContain('<!-- turfwar:start -->');
  });

  it('writes nothing on a second run when nothing changed, even though the clock moved', async () => {
    singlePull();
    await refresh(github, [10], OPTIONS);
    const writesAfterFirst = github.writes.length;
    await refresh(github, [10], { ...OPTIONS, now: () => new Date('2026-12-06T13:30:00Z') });
    expect(github.writes.length).toBe(writesAfterFirst);
  });

  it('on an approval: the group turns green, with no comment: GitHub shows approvals', async () => {
    const pull = singlePull();
    await refresh(github, [10], OPTIONS);
    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], OPTIONS);
    expect(readState(pull.body)?.statuses['@acme/payments']?.kind).toBe('ok');
    expect(github.writes.filter((write) => write.kind === 'comment')).toEqual([]);
  });

  it('on a push: an approval stays where its files are untouched and goes stale where they changed', async () => {
    const pull = singlePull();
    pull.reviews.push(
      { user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] },
      { user: 'ravi', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] },
    );
    await refresh(github, [10], OPTIONS);
    // A second commit changes bucket.go only.
    pull.headSha = sha('a2');
    pull.commits = [sha('a1'), sha('a2')];
    tree(sha('a2'), { 'services/checkout/handler.go': 'h1', 'pkg/bucket.go': 'b2', 'config/secrets/redis.yaml': 'r1' });
    github.comparisons.set(`${sha('a1')}...${sha('a2')}`, { 'pkg/bucket.go': { additions: 6, deletions: 2 } });
    await refresh(github, [10], OPTIONS);

    const state = readState(pull.body);
    expect(state?.statuses['@acme/payments']?.kind).toBe('ok');
    expect(state?.statuses['@acme/platform']?.kind).toBe('stale');
    expect(pull.body).toContain('approved by <code>@kim</code> at HEAD~1, untouched since');
    expect(pull.body).toContain(' · <code>@ravi</code> approved at HEAD~1<details open>');
    expect(pull.body).not.toContain('before the latest push');
    expect(pull.body).toContain(`changed since HEAD~1: <a href="https://github.com/acme/shop/pull/10/files/${sha('a1')}..${sha('a2')}">+6 −2</a>`);
    expect(pull.body).not.toContain('diff since approval');
    const note = github.writes.filter((write) => write.kind === 'comment').at(-1);
    expect(note?.kind === 'comment' && note.body).toContain('Stale · <samp><span>@</span>acme/platform</samp>');
    expect(note?.kind === 'comment' && note.body).toContain('<code>pkg/bucket.go</code>');
  });

  it('lists owner groups by the attention they need: stale, needs review, approved', async () => {
    const pull = singlePull();
    pull.reviews.push(
      { user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] },
      { user: 'ravi', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] },
    );
    pull.headSha = sha('a2');
    pull.commits = [sha('a1'), sha('a2')];
    tree(sha('a2'), { 'services/checkout/handler.go': 'h1', 'pkg/bucket.go': 'b2', 'config/secrets/redis.yaml': 'r1' });
    await refresh(github, [10], OPTIONS);
    const order = [...(pull.body ?? '').matchAll(/<b><samp><span>@<\/span>([^<]+)<\/samp><\/b>/g)].map((match) => match[1]);
    // platform stale (bucket.go changed), security untouched, payments approved.
    expect(order).toEqual(['acme/platform', 'acme/security', 'acme/payments']);
  });

  it('labels files by as much of the path as tells them apart, within 40 characters', async () => {
    const pull = singlePull();
    pull.files.push(
      { path: 'services/checkout/api/internal/ratelimit/middleware/token_bucket_handler.go', additions: 9, deletions: 0 },
      { path: 'services/checkout/web/src/components/review/index.ts', additions: 1, deletions: 0 },
      { path: 'services/checkout/web/src/components/stack/index.ts', additions: 1, deletions: 0 },
    );
    await refresh(github, [10], OPTIONS);
    // Too long for 40 characters: folders shrink to first letters, the nearest spelled out while they fit.
    expect(pull.body).toContain('<samp>s/c/a/i/r/m/token_bucket_handler.go</samp>');
    // Two index.ts: each keeps the folder that tells it apart.
    expect(pull.body).toContain('title="services/checkout/web/src/components/review/index.ts"><samp>s/c/web/src/components/review/index.ts</samp>');
    expect(pull.body).toContain('<samp>s/c/web/src/components/stack/index.ts</samp>');
  });

  it('a label too long for 40 characters keeps the folder that tells it apart, and shortens the ones after it', async () => {
    const pull = singlePull();
    pull.files.push(
      { path: 'services/checkout/web/src/components/limits/index.ts', additions: 1, deletions: 0 },
      { path: 'services/storefront/web/src/components/limits/index.ts', additions: 1, deletions: 0 },
    );
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('<samp>s/checkout/w/s/c/limits/index.ts</samp>');
    expect(pull.body).toContain('<samp>s/storefront/w/s/c/limits/index.ts</samp>');
    // A short path is shown whole, with no tooltip to repeat it.
    expect(pull.body).toContain('#diff-b1606b6a7b803da7581331a0fd27a3b5f1f83db22c5d96ec6ac606668cdb7b0c"><samp>pkg/bucket.go</samp>');
  });

  it('never notifies anyone from the description when two or more people could approve', async () => {
    const pull = singlePull();
    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], OPTIONS);
    const visible = (pull.body ?? '').replace(/<!-- turfwar:state [\s\S]*? -->/, '');
    expect(visible).toContain('<samp><span>@</span>acme/payments</samp>');
    expect(visible).toContain('needs review from <code>@ravi</code> or <code>@mei</code>');
    // Every @name is a team in the span trick or a person in code: neither is linked.
    expect(visible.replace(/<code>@[\w-]+<\/code>/g, '')).not.toMatch(/@[\w-]/);
  });

  it('mentions the one person who can still approve a group, unless the config says not to', async () => {
    const pull = singlePull();
    // The author is in payments: luis is the only one left who can approve it.
    pull.author = 'kim';
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('needs review from @luis');
    expect(pull.body).toContain('needs review from <code>@ravi</code> or <code>@mei</code>');

    github.textByRef.get('main')!['.github/turfwar.yml'] = 'mention_lone_members: false\n';
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('needs review from <code>@luis</code>');
    expect(pull.body).not.toMatch(/(?<!<code>)@luis/);
  });

  it('colours line counts with the only colour GitHub Markdown keeps: its math', async () => {
    const pull = singlePull();
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('</samp></a> $\\color{#2da44e}{\\textsf{+18}}$ $\\color{#e5534b}{\\textsf{−6}}$');
  });

  it('in a dry run, computes everything and writes nothing', async () => {
    singlePull();
    const outcomes = await refresh(github, [10], { ...OPTIONS, dryRun: true });
    expect(outcomes[0]?.mapMarkdown).toContain('Code-owner review map');
    expect(github.writes).toEqual([]);
  });

  it('when GitHub refuses the writes, warns and carries on', async () => {
    singlePull();
    github.refuseWritesWith = 403;
    const outcomes = await refresh(github, [10], OPTIONS);
    expect(outcomes).toHaveLength(1);
    expect(warnings.some((warning) => warning.includes('could not write'))).toBe(true);
  });

  it('falls back to the config for teams the token cannot read', async () => {
    github.teams.clear();
    github.textByRef.set('main', {
      '.github/CODEOWNERS': CODEOWNERS,
      '.github/turfwar.yml': `${CONFIG}\nteams:\n  "@acme/payments": [kim]\n`,
    });
    const pull = singlePull();
    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], OPTIONS);
    expect(readState(pull.body)?.statuses['@acme/payments']?.kind).toBe('ok');
    expect(pull.body).toContain("Can't read the members of <samp><span>@</span>acme/platform</samp>");
  });
});

describe('with an image branch', () => {
  const IMAGES = { ...OPTIONS, imageBranch: 'turfwar-images' };
  const RAW = 'https://github.com/acme/shop/raw/turfwar-images/';

  it('names the one person who can still approve in text under the picture, which cannot mention', async () => {
    const pull = singlePull();
    pull.author = 'kim';
    await refresh(github, [10], IMAGES);
    expect(pull.body).toContain('alt="Needs review · @acme/payments · 1 file · +18 −6" align="absmiddle"></picture></summary><sub>Waiting on @luis</sub><br>');
    // Two who could still approve: named in the picture, no line.
    expect(pull.body).toContain('needs review from @ravi or @mei" align="absmiddle"></picture></summary><a ');
    expect(pull.body).not.toContain('Waiting on @ravi');
  });

  it('draws the map in clickable pieces, publishes them, and only then writes the description', async () => {
    const pull = singlePull();
    pull.unresolvedByPath = { 'pkg/bucket.go': 1 };
    pull.firstUnresolvedUrlByPath = { 'pkg/bucket.go': 'https://github.com/acme/shop/pull/10#discussion_r501' };
    await refresh(github, [10], IMAGES);
    const files = github.filesOn('turfwar-images');
    const linked = [...(pull.body ?? '').matchAll(/turfwar-images\/([0-9a-f]+\.svg)/g)].map((match) => match[1] as string);
    expect(linked.length).toBeGreaterThan(8);
    for (const name of linked) expect(files.has(name)).toBe(true);
    // A group's headline is the clickable summary of its files.
    expect(pull.body).toContain(`<details open><summary><picture><source media="(prefers-color-scheme: dark)" srcset="${RAW}`);
    expect(pull.body).toContain('alt="Needs review · @acme/payments · 1 file · +18 −6 · needs review from @kim or @luis"');
    // A file line is a picture inside a link to the file.
    expect(pull.body).toMatch(/<a href="https:\/\/github.com\/acme\/shop\/pull\/10\/files#diff-[0-9a-f]+"><picture>[^]*?alt="services\/checkout\/handler.go \+18 −6"/);
    expect(pull.body).toMatch(/<a href="https:\/\/github.com\/acme\/shop\/pull\/10#discussion_r501"><picture>[^]*?alt="1 unresolved"/);
    expect(pull.body).not.toContain('Links</summary>');
    const drawnWords = [...files.values()].join('');
    for (const word of ['Code-owner review map', '@acme/payments', 'services/checkout/handler.go', '1 unresolved', 'Needs review'])
      expect(drawnWords).toContain(word);
    expect(pull.body).toContain('last updated 2026-12-06 12:00 UTC by <a href="https://github.com/veracioux/turfwar">turfwar</a> · head');
    const order = github.writes.map((write) => write.kind);
    expect(order.indexOf('branch')).toBeLessThan(order.indexOf('body'));
    // The branch starts with no history of its own.
    const head = github.branches.get('turfwar-images') as string;
    expect(github.commits.get(head)?.parents).toEqual([]);
  });

  it('adds nothing and writes nothing on a second run with nothing new', async () => {
    singlePull();
    await refresh(github, [10], IMAGES);
    const writes = github.writes.length;
    await refresh(github, [10], { ...IMAGES, now: () => new Date('2026-12-06T15:00:00Z') });
    expect(github.writes.length).toBe(writes);
  });

  it('keeps earlier images when it adds new ones', async () => {
    const pull = singlePull();
    await refresh(github, [10], IMAGES);
    const before = new Set(github.filesOn('turfwar-images').keys());
    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], IMAGES);
    const after = new Set(github.filesOn('turfwar-images').keys());
    for (const name of before) expect(after.has(name)).toBe(true);
    expect(after.size).toBeGreaterThan(before.size);
  });

  it('falls back to Markdown, with a warning, when the branch cannot be written', async () => {
    const pull = singlePull();
    github.refuseBranchWith = 403;
    await refresh(github, [10], IMAGES);
    expect(pull.body).toContain('Code-owner review map');
    expect(pull.body).not.toContain(RAW);
    expect(warnings.some((warning) => warning.includes('could not publish images to turfwar-images'))).toBe(true);
  });

  it('publishes nothing in a dry run', async () => {
    singlePull();
    await refresh(github, [10], { ...IMAGES, dryRun: true });
    expect(github.branches.size).toBe(0);
  });
});

function stackOfThree() {
  repoWith('core', 'wiring');
  const core = github.addPull({
    number: 101,
    title: 'Token bucket core',
    headRef: 'core',
    baseRef: 'main',
    headSha: sha('c1'),
    files: [
      { path: 'pkg/bucket.go', additions: 96, deletions: 0 },
      { path: 'config/secrets/redis.yaml', additions: 4, deletions: 0 },
    ],
  });
  tree(sha('c1'), { 'pkg/bucket.go': 'b1', 'config/secrets/redis.yaml': 'r1' });
  const wiring = github.addPull({
    number: 102,
    title: 'Wire it into checkout',
    headRef: 'wiring',
    baseRef: 'core',
    headSha: sha('w1'),
    files: [{ path: 'services/checkout/handler.go', additions: 18, deletions: 6 }],
  });
  tree(sha('w1'), { 'services/checkout/handler.go': 'h1' });
  const docs = github.addPull({
    number: 103,
    title: 'Runbook',
    headRef: 'docs',
    baseRef: 'wiring',
    headSha: sha('d1'),
    files: [
      { path: 'docs/runbook.md', additions: 22, deletions: 3 },
      { path: 'services/checkout/handler.go', additions: 3, deletions: 1 },
    ],
  });
  tree(sha('d1'), { 'docs/runbook.md': 'r1', 'services/checkout/handler.go': 'h9' });
  return { core, wiring, docs };
}

describe('a stack', () => {

  it('finds the chain from any member', async () => {
    stackOfThree();
    const open = await github.listOpenPulls();
    for (const number of [101, 102, 103])
      expect(chainOf({ ...(await github.getPull(number)) }, open)).toEqual([101, 102, 103]);
  });

  it('one event refreshes every pull request in the stack, each marked as the current column', async () => {
    const { core, wiring, docs } = stackOfThree();
    const outcomes = await refresh(github, [102], OPTIONS);
    expect(outcomes.map((outcome) => outcome.number)).toEqual([101, 102, 103]);
    for (const pull of [core, wiring, docs]) {
      expect(pull.body).toContain('#### Stack');
      expect(readState(pull.body)?.stack).toEqual([101, 102, 103]);
    }
    expect(core.body).toContain('⚪ [1st (#101)](https://github.com/acme/shop/pull/101 "Token bucket core") (this PR) |');
    expect(wiring.body).toContain('[2nd (#102)](https://github.com/acme/shop/pull/102 "Wire it into checkout") (this PR) |');
    expect(docs.body).toContain('[3rd (#103)](https://github.com/acme/shop/pull/103 "Runbook") (this PR) |');
    expect(core.body?.match(/\(this PR\)/g)).toHaveLength(1);
    expect(wiring.body).toContain('#### This PR · 2nd (#102)');
    expect(wiring.body).not.toContain('also changed in');
    expect(core.body).not.toContain('Next to land');
  });

  it('a restack that leaves a file alone keeps its approval; the amended file goes stale', async () => {
    const { core, wiring } = stackOfThree();
    core.reviews.push({ user: 'ravi', state: 'APPROVED', commitId: sha('c1'), submittedAt: at(), onBehalfOf: [] });
    wiring.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('w1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [101], OPTIONS);

    // Amend core's bucket.go and force-push; rebase wiring onto it without touching its files.
    core.headSha = sha('c2');
    core.commits = [sha('c2')];
    tree(sha('c2'), { 'pkg/bucket.go': 'b2', 'config/secrets/redis.yaml': 'r1' });
    wiring.headSha = sha('w2');
    wiring.commits = [sha('w2')];
    tree(sha('w2'), { 'services/checkout/handler.go': 'h1' });
    await refresh(github, [101], OPTIONS);

    expect(readState(core.body)?.statuses['@acme/platform']?.kind).toBe('stale');
    expect(core.body).toContain(`<a href="https://github.com/acme/shop/compare/${sha('c1')}..${sha('c2')}">changed</a> since c100000`);
    expect(readState(wiring.body)?.statuses['@acme/payments']?.kind).toBe('ok');
    expect(wiring.body).toContain('approved by <code>@kim</code><');
    expect(wiring.body).not.toContain('force-push');
    expect(core.body).not.toContain('[!NOTE]');
  });

  it('a stale approval gets one note, from its own pull request\'s run, however many runs refresh the stack', async () => {
    const { core, wiring } = stackOfThree();
    core.reviews.push({ user: 'ravi', state: 'APPROVED', commitId: sha('c1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [101], OPTIONS);
    // A push to core, and a restack of wiring: two runs, as GitHub starts for two pushes.
    core.headSha = sha('c2');
    core.commits = [sha('c1'), sha('c2')];
    tree(sha('c2'), { 'pkg/bucket.go': 'b2', 'config/secrets/redis.yaml': 'r1' });
    wiring.headSha = sha('w2');
    tree(sha('w2'), { 'services/checkout/handler.go': 'h1' });
    await refresh(github, [102], OPTIONS);
    const notesOn = (number: number) => github.writes.filter((write) => write.kind === 'comment' && write.number === number);
    expect(notesOn(101)).toHaveLength(0);
    await refresh(github, [101], OPTIONS);
    await refresh(github, [101], OPTIONS);
    expect(notesOn(101)).toHaveLength(1);
    const note = notesOn(101)[0];
    expect(note?.kind === 'comment' && note.body).toContain(`<!-- turfwar:note ${sha('c2')} @acme/platform -->`);
  });

  it('lists in the legend only the marks the grid shows', async () => {
    const { wiring } = stackOfThree();
    await refresh(github, [102], OPTIONS);
    // Nothing approved yet, nothing merged: needs review, and owners with no files in a column.
    expect(wiring.body).toContain('<sub>⚪ needs review · — no files for that owner</sub>');
  });

  it('a merged pull request keeps its place in the grid', async () => {
    const { core, wiring } = stackOfThree();
    for (const [pull, user, commit] of [
      [core, 'ravi', sha('c1')],
      [core, 'sam', sha('c1')],
      [core, 'noor', sha('c1')],
    ] as const)
      pull.reviews.push({ user, state: 'APPROVED', commitId: commit, submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [101], OPTIONS);
    expect(core.body).toContain('> [!TIP]\n> Every owner group has approved the current head.');
    expect(core.body).toContain('#### This PR · 1st (#101)\n\n');

    core.state = 'closed';
    core.isMerged = true;
    wiring.baseRef = 'main';
    await refresh(github, [102], OPTIONS);
    expect(readState(wiring.body)?.stack).toEqual([101, 102, 103]);
    expect(wiring.body).toContain('| 🟣 [1st (#101)](https://github.com/acme/shop/pull/101 "Token bucket core") |');
    expect(wiring.body).toContain('🟣 merged · — no files');
    expect(wiring.body).not.toContain('· merged |');
    // A group's approval is the outline thumb; the solid one means a whole pull request.
    expect(wiring.body).toContain('| <samp><span>@</span>acme/platform</samp> | ✅ | — | — |');
    // Drawn, the map says the same in its alt text.
    await refresh(github, [102], { ...OPTIONS, imageBranch: 'turfwar-images' });
    expect(wiring.body).toContain('alt="Stack: owners by pull request. Merged: 1st (#101). This PR · 2nd (#102)');
    // The grid is a picture per column: each other pull request's column links to it, this one's does not.
    expect(wiring.body).toMatch(/<a href="https:\/\/github.com\/acme\/shop\/pull\/101"><picture>[^]*?alt="1st \(#101\), merged: /);
    expect(wiring.body).toMatch(/<a href="https:\/\/github.com\/acme\/shop\/pull\/103"><picture>[^]*?alt="3rd \(#103\): /);
    expect(wiring.body).not.toContain('<a href="https://github.com/acme/shop/pull/102"><picture>');
    expect(wiring.body).toMatch(/<p>(<a href="[^"]+">)?<picture>[^]*<\/picture>(<\/a>)?<\/p>/);
    expect(wiring.body).not.toContain('Next to land');
  });
});

describe('which events refresh what', () => {
  it.each([
    ['pull_request', { action: 'opened', pull_request: { number: 5 } }, '', [5]],
    ['pull_request', { action: 'edited', pull_request: { number: 5 } }, '', null],
    ['pull_request', { action: 'edited', changes: { base: { ref: { from: 'x' } } }, pull_request: { number: 5 } }, '', [5]],
    ['pull_request', { action: 'closed', pull_request: { number: 5 } }, '', null],
    ['pull_request_review', { action: 'submitted', pull_request: { number: 6 } }, '', [6]],
    ['pull_request_review_thread', { action: 'resolved', pull_request: { number: 7 } }, '', [7]],
    ['workflow_dispatch', {}, '', 'all'],
    ['workflow_dispatch', {}, '12, 13', [12, 13]],
    ['workflow_dispatch', {}, 'all', 'all'],
    ['workflow_dispatch', {}, 'twelve', null],
    ['push', {}, '', null],
  ] as const)('%s %o with pr=%s', (event, payload, prInput, expected) => {
    expect(targetsFor(event, payload as never, prInput)).toEqual(expected as never);
  });
});

describe('with the map in a comment', () => {
  const inComments = () => {
    for (const files of github.textByRef.values()) files['.github/turfwar.yml'] = `${CONFIG}\npr_description:\n  enabled: false\ncomment:\n  enabled: true\n`;
  };
  const mapComments = (number: number) => (github.comments.get(number) ?? []).filter((comment) => comment.body.includes('<!-- turfwar:start -->'));

  it('posts the map as a comment and leaves the description alone', async () => {
    const pull = singlePull();
    inComments();
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toBe('Adds a token bucket.\n\nCloses #3.');
    expect(mapComments(10)).toHaveLength(1);
    expect(mapComments(10)[0]?.body).toContain('Code-owner review map');
    expect(github.writes.some((write) => write.kind === 'body')).toBe(false);
  });

  it('edits the map comment in place when it changes: an edit notifies nobody', async () => {
    const pull = singlePull();
    inComments();
    await refresh(github, [10], OPTIONS);
    const [first] = mapComments(10);
    await github.createComment(10, 'Looks good so far.');
    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    github.writes.length = 0;
    await refresh(github, [10], OPTIONS);
    expect(mapComments(10)).toEqual([first as IssueComment]);
    expect(first?.body).toContain('approved by <code>@kim</code> at HEAD');
    expect(github.writes.map((write) => write.kind)).toEqual(['editComment']);
  });

  it('with bump, posts a changed map anew and deletes the old one, so it is always the latest comment', async () => {
    const pull = singlePull();
    inComments();
    for (const files of github.textByRef.values()) files['.github/turfwar.yml'] += '  bump: true\n';
    await refresh(github, [10], OPTIONS);
    await github.createComment(10, 'Looks good so far.');
    // Nothing changed: no new comment, however many runs.
    github.writes.length = 0;
    await refresh(github, [10], { ...OPTIONS, now: () => new Date('2026-12-06T13:00:00Z') });
    expect(github.writes).toEqual([]);

    pull.reviews.push({ user: 'kim', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], OPTIONS);
    const comments = github.comments.get(10) ?? [];
    expect(mapComments(10)).toHaveLength(1);
    expect(comments[comments.length - 1]).toBe(mapComments(10)[0]);
    expect(comments[comments.length - 1]?.body).toContain('approved by <code>@kim</code> at HEAD');
    expect(github.writes.map((write) => write.kind)).toEqual(['comment', 'deleteComment']);
  });

  it('moves a map out of the description when the config moves it to a comment', async () => {
    const pull = singlePull();
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toContain('Code-owner review map');
    inComments();
    await refresh(github, [10], OPTIONS);
    expect(pull.body).toBe('Adds a token bucket.\n\nCloses #3.');
    expect(mapComments(10)).toHaveLength(1);
  });

  it.each([
    ['edited in place, stays above the note', '', 'in the comment above', [false, true]],
    ['reposted with bump, goes below it', '  bump: true\n', 'in the comment below', [true, false]],
  ] as const)('a stale note points to the map comment: %s', async (_name, extra, words, isNoteFirst) => {
    const pull = singlePull();
    inComments();
    for (const files of github.textByRef.values()) files['.github/turfwar.yml'] += extra;
    pull.reviews.push({ user: 'ravi', state: 'APPROVED', commitId: sha('a1'), submittedAt: at(), onBehalfOf: [] });
    await refresh(github, [10], OPTIONS);
    pull.headSha = sha('a2');
    pull.commits = [sha('a1'), sha('a2')];
    tree(sha('a2'), { 'services/checkout/handler.go': 'h1', 'pkg/bucket.go': 'b2', 'config/secrets/redis.yaml': 'r1' });
    await refresh(github, [10], OPTIONS);
    const bodies = (github.comments.get(10) ?? []).map((comment) => comment.body);
    expect(bodies).toHaveLength(2);
    expect(bodies.map((body) => body.includes('<!-- turfwar:note -->'))).toEqual([...isNoteFirst]);
    expect(bodies.find((body) => body.includes('<!-- turfwar:note -->'))).toContain(`the full map is ${words}`);
  });


  it('remembers a merged pull request in the stack from its map comment', async () => {
    const { core, wiring } = stackOfThree();
    inComments();
    await refresh(github, [101], OPTIONS);
    core.state = 'closed';
    core.isMerged = true;
    wiring.baseRef = 'main';
    await refresh(github, [102], OPTIONS);
    expect(readState(mapComments(102)[0]?.body ?? null)?.stack).toEqual([101, 102, 103]);
  });
});
