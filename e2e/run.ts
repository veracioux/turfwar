/**
 * Live end-to-end run against a private sandbox repository.
 *
 * Acts as one GitHub user (TURFWAR_E2E_USER), whose token (TURFWAR_E2E_TOKEN, scopes `repo` and
 * `workflow`) does everything: the run refuses to start when the token belongs to someone else.
 * A pull request's author cannot approve it: `github-actions[bot]` opens the pull requests through
 * a helper workflow, and the user reviews them.
 *
 * The scenario is the mockup's: a stack of three, approvals, an amend and restack, a required
 * second approval, a config change, and the bottom one landing.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type MapState, readState } from '../src/render.js';

const TOKEN = process.env.TURFWAR_E2E_TOKEN ?? '';
const USER = process.env.TURFWAR_E2E_USER ?? '';
const REPO_NAME = process.env.TURFWAR_E2E_REPO ?? 'turfwar-sandbox';
const FULL = `${USER}/${REPO_NAME}`;
const ROOT = join(import.meta.dir, '..');
const WORK = join(ROOT, '.tmp', 'sandbox');
const RUN = `e2e-${Date.now().toString(36)}`;
const TEAM = '@turfwar-sandbox/security';
const GHOST = '@turfwar-docs-owner-x7';
/** Draw rows and changing pills as images, published to this branch of the sandbox. */
const IMAGE_BRANCH = process.env.TURFWAR_E2E_IMAGE_BRANCH ?? '';

if (!TOKEN || !USER) {
  console.error('Set TURFWAR_E2E_TOKEN and TURFWAR_E2E_USER: the sandbox account and its token (e.g. `gh auth token --user <sandbox-user>`).');
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------
// GitHub

async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; ok404?: boolean } = {}): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'turfwar-e2e',
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (init.ok404 && response.status === 404) return null as T;
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} → ${response.status} ${await response.text()}`);
  return (response.status === 204 ? null : await response.json()) as T;
}

interface Pull {
  number: number;
  body: string | null;
  state: string;
  merged?: boolean;
  head: { ref: string; sha: string };
  base: { ref: string };
  labels: { name: string }[];
}

const getPull = (number: number) => api<Pull>(`/repos/${FULL}/pulls/${number}`);

async function comments(number: number): Promise<string[]> {
  const issueComments = await api<{ body: string }[]>(`/repos/${FULL}/issues/${number}/comments?per_page=100`);
  return issueComments.map((comment) => comment.body).filter((body) => body.includes('<!-- turfwar:note -->'));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until no turfwar run is queued or running, twice in a row. */
async function settle(): Promise<void> {
  let quiet = 0;
  const deadline = Date.now() + 8 * 60_000;
  while (quiet < 2) {
    if (Date.now() > deadline) throw new Error('turfwar runs did not settle within 8 minutes');
    await sleep(10_000);
    const busy = await Promise.all(
      ['queued', 'in_progress', 'waiting', 'pending'].map((status) =>
        api<{ total_count: number }>(`/repos/${FULL}/actions/workflows/turfwar.yml/runs?status=${status}&per_page=1`),
      ),
    );
    quiet = busy.every((runs) => runs.total_count === 0) ? quiet + 1 : 0;
  }
}

/** Poll until `holds` is true, letting turfwar runs settle between looks. */
async function until(what: string, holds: () => Promise<boolean>, minutes = 6): Promise<void> {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    await settle();
    if (await holds()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    console.log(`  … still waiting for: ${what}`);
  }
}

async function dispatch(workflow: string, inputs: Record<string, string>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await api(`/repos/${FULL}/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: { ref: 'main', inputs } });
      return;
    } catch (error) {
      // A workflow pushed seconds ago is not dispatchable yet.
      if (attempt > 12) throw error;
      await sleep(5_000);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Git, as the sandbox user only: the global config (identity, SSH rewrites, signing) is ignored.

/** Weekend timestamps, a minute or two apart. */
let clock = (() => {
  const now = new Date();
  const sunday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - now.getUTCDay(), 14, 0, 0));
  return sunday.getTime();
})();
function tick(): string {
  clock += (60 + Math.floor(Math.random() * 120)) * 1000;
  return new Date(clock).toISOString();
}

function git(args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync('git', args, {
    cwd: WORK,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      E2E_TOKEN: TOKEN,
      ...env,
    },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

function commit(message: string, amend = false): string {
  const at = tick();
  git(['add', '-A']);
  git(['commit', '-q', ...(amend ? ['--amend'] : []), '-m', message], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  return git(['rev-parse', 'HEAD']);
}

function push(...refspecs: string[]): void {
  git([
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=!f() { echo username=x-access-token; echo "password=$E2E_TOKEN"; }; f',
    'push',
    '-q',
    '--force',
    `https://github.com/${FULL}.git`,
    ...refspecs,
  ]);
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(WORK, path)), { recursive: true });
  writeFileSync(join(WORK, path), text);
}

// ---------------------------------------------------------------------------------------------
// Checks

let failures = 0;
function expectThat(name: string, condition: boolean, detail = ''): void {
  console.log(`${condition ? '  ✓' : '  ✗'} ${name}${condition || !detail ? '' : `\n      ${detail}`}`);
  if (!condition) failures++;
}

const status = (state: MapState | null, key: string) => state?.statuses[key];

/** Whether `text` follows the glyph for `kind`, as an emoji or as an image, optionally after `prefix`. */
function glyphBefore(body: string | null | undefined, kind: 'ok' | 'part' | 'stale' | 'wait' | 'merged', text: string, prefix = ''): boolean {
  const emoji = { ok: '🟢', part: '🟡', stale: '🟠', wait: '⚪', merged: '🟣' }[kind];
  const image = { ok: 'approved', part: 'partly-approved', stale: 'stale', wait: 'needs-review', merged: 'merged' }[kind];
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const glyph = `(?:${escape(emoji)}|<img src="[^"]*/${image}\\.svg"[^>]*>)`;
  return new RegExp(`${escape(prefix)}${glyph} ${escape(text)}`).test(body ?? '');
}
const labels = (pull: Pull) => pull.labels.map((label) => label.name).sort();

/** Whether a pull request's map names it as next to land: in the Markdown, or (image mode) in its state. */
function isNextToLand(pull: Pull, number: number): boolean {
  if (!IMAGE_BRANCH) return pull.body?.includes(`**Next to land:** [2nd (#${number})]`) ?? false;
  return pull.body?.includes(`Next to land: 2nd (#${number})`) ?? false;
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const tokenUser = await api<{ login: string }>('/user');
  if (tokenUser.login.toLowerCase() !== USER.toLowerCase()) throw new Error(`token belongs to ${tokenUser.login}, not ${USER}`);
  const { id } = await api<{ id: number }>(`/users/${USER}`);
  console.log(`Acting as ${tokenUser.login} on ${FULL} (run ${RUN})`);

  // Repository and its Actions settings.
  if (!(await api(`/repos/${FULL}`, { ok404: true }))) {
    await api('/user/repos', { method: 'POST', body: { name: REPO_NAME, private: true, description: 'turfwar e2e sandbox' } });
    console.log('Created the sandbox repository');
  }
  // GitHub retargets a dependent pull request only when it deletes the merged branch itself.
  await api(`/repos/${FULL}`, { method: 'PATCH', body: { delete_branch_on_merge: true } });
  await api(`/repos/${FULL}/actions/permissions/workflow`, {
    method: 'PUT',
    body: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true },
  });

  // Close what an earlier run left open.
  for (const pull of await api<Pull[]>(`/repos/${FULL}/pulls?state=open&per_page=100`))
    await api(`/repos/${FULL}/pulls/${pull.number}`, { method: 'PATCH', body: { state: 'closed' } });

  // A fresh main: the action as built, its workflow, the helper that opens pull requests, the code.
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', USER]);
  git(['config', 'user.email', `${id}+${USER}@users.noreply.github.com`]);
  git(['config', 'commit.gpgsign', 'false']);
  cpSync(join(ROOT, 'action.yml'), join(WORK, '.github/actions/turfwar/action.yml'));
  cpSync(join(ROOT, 'dist/index.mjs'), join(WORK, '.github/actions/turfwar/dist/index.mjs'));
  write(
    '.github/CODEOWNERS',
    ['*                  @' + USER, `/config/secrets/   ${TEAM}`, `/docs/             ${GHOST}`, ''].join('\n'),
  );
  // A vendored action cannot point at its own images; TURFWAR_E2E_ASSETS stands in for the action's repository.
  const assets = process.env.TURFWAR_E2E_ASSETS;
  const images = assets
    ? [
        'glyphs:',
        ...['approved', 'group-approved', 'partly-approved', 'stale', 'needs-review', 'merged'].map((name) => `  ${name.replace('-', '_')}: ${assets}/${name}.svg`),
        'pills:',
        ...['approved', 'partly-approved', 'stale', 'needs-review'].flatMap((name) => [
          `  ${name.replace('-', '_')}:`,
          `    light: ${assets}/pill-${name}-light.svg`,
          `    dark: ${assets}/pill-${name}-dark.svg`,
        ]),
        `file_icon: ${assets}/file.svg`,
      ]
    : [];
  const config = (required: number) =>
    ['labels: all', 'teams:', `  "${TEAM}": [${USER}]`, 'require:', `  "${TEAM}": ${required}`, ...images, ''].join('\n');
  write('.github/turfwar.yml', config(2));
  write(
    '.github/workflows/turfwar.yml',
    `name: turfwar
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, edited]
  pull_request_review:
    types: [submitted, dismissed, edited]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request numbers, or "all"
        default: all
permissions:
  contents: ${IMAGE_BRANCH ? 'write' : 'read'}
  pull-requests: write
  issues: write
concurrency:
  group: turfwar-\${{ github.event.pull_request.number || inputs.pr || 'all' }}
jobs:
  map:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          sparse-checkout: .github/actions
      - uses: ./.github/actions/turfwar
        with:
          pr: \${{ inputs.pr }}
${IMAGE_BRANCH ? `          image-branch: ${IMAGE_BRANCH}\n` : ''}`,
  );
  write(
    '.github/workflows/sandbox-open-pr.yml',
    `name: sandbox-open-pr
on:
  workflow_dispatch:
    inputs:
      head: { required: true }
      base: { required: true }
      title: { required: true }
permissions:
  contents: read
  pull-requests: write
jobs:
  open:
    runs-on: ubuntu-latest
    steps:
      - run: gh pr create --repo "$GITHUB_REPOSITORY" --head "$HEAD" --base "$BASE" --title "$TITLE" --body "Opened by a turfwar e2e run."
        env:
          GH_TOKEN: \${{ github.token }}
          HEAD: \${{ inputs.head }}
          BASE: \${{ inputs.base }}
          TITLE: \${{ inputs.title }}
`,
  );
  write('pkg/ratelimit/bucket.go', 'package ratelimit\n\n// Bucket is a token bucket.\ntype Bucket struct{ capacity, tokens int }\n');
  write('config/secrets/redis.yaml', 'redis:\n  url: ${secret:redis-url}\n');
  write('services/checkout/handler.go', 'package checkout\n\nfunc Handle() {}\n');
  write('docs/runbook.md', '# Checkout runbook\n');
  commit('Sandbox base');
  push('main:main');

  // A stack of three.
  const branch = (name: string) => `${RUN}/${name}`;
  git(['checkout', '-q', '-b', branch('core')]);
  write('pkg/ratelimit/bucket.go', 'package ratelimit\n\ntype Bucket struct{ capacity, tokens int }\n\nfunc (b *Bucket) Take() bool { return b.tokens > 0 }\n');
  write('config/secrets/redis.yaml', 'redis:\n  url: ${secret:redis-url}\n  tls: true\n');
  const core1 = commit('Token bucket core');
  git(['checkout', '-q', '-b', branch('wiring')]);
  write('services/checkout/handler.go', 'package checkout\n\nfunc Handle() {\n\t// rate limited\n}\n');
  write('docs/runbook.md', '# Checkout runbook\n\n## 429s\n');
  const wiring1 = commit('Wire rate limiting into checkout');
  git(['checkout', '-q', '-b', branch('docs')]);
  write('docs/runbook.md', '# Checkout runbook\n\n## 429s\n\nCheck the bucket size first.\n');
  write('services/checkout/handler.go', 'package checkout\n\nfunc Handle() {\n\t// rate limited; see the runbook\n}\n');
  commit('Runbook and a clearer 429');
  push(`${branch('core')}:refs/heads/${branch('core')}`, `${branch('wiring')}:refs/heads/${branch('wiring')}`, `${branch('docs')}:refs/heads/${branch('docs')}`);

  const numbers: Record<'core' | 'wiring' | 'docs', number> = { core: 0, wiring: 0, docs: 0 };
  for (const [name, base, title] of [
    ['core', 'main', 'Token bucket core'],
    ['wiring', branch('core'), 'Wire rate limiting into checkout'],
    ['docs', branch('wiring'), 'Runbook and a clearer 429'],
  ] as const) {
    await dispatch('sandbox-open-pr.yml', { head: branch(name), base, title });
    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      const found = await api<Pull[]>(`/repos/${FULL}/pulls?state=open&head=${USER}:${encodeURIComponent(branch(name))}`);
      if (found[0]) {
        numbers[name] = found[0].number;
        break;
      }
      if (Date.now() > deadline) throw new Error(`pull request for ${name} was not opened`);
      await sleep(5_000);
    }
  }
  const { core, wiring, docs } = numbers;
  console.log(`Opened #${core} ← #${wiring} ← #${docs}`);

  // Pull requests opened by the workflow token start no workflow; ask for a refresh.
  console.log('\n1. The stack opens');
  await dispatch('turfwar.yml', { pr: 'all' });
  await until('maps on all three', async () => {
    const pulls = await Promise.all([core, wiring, docs].map(getPull));
    return pulls.every((pull) => readState(pull.body)?.stack.length === 3);
  });
  {
    const [corePull, wiringPull, docsPull] = await Promise.all([core, wiring, docs].map(getPull));
    const coreState = readState(corePull?.body ?? null);
    expectThat('every map lists the stack bottom first', [corePull, wiringPull, docsPull].every((pull) => JSON.stringify(readState(pull?.body ?? null)?.stack) === JSON.stringify([core, wiring, docs])));
    expectThat(`#${core}: @${USER} needs review`, status(coreState, `@${USER}`)?.kind === 'wait');
    expectThat(`#${core}: ${TEAM} needs review, 2 required`, status(coreState, TEAM)?.kind === 'wait' && status(coreState, TEAM)?.need === 2);
    if (!IMAGE_BRANCH) expectThat(`#${core}: marked as the current column`, (corePull?.body ?? '').includes(`[1st (#${core})](https://github.com/${FULL}/pull/${core} "Token bucket core") (this PR)`), corePull?.body ?? '');
    expectThat(`#${wiring}: ${GHOST} owns the runbook`, status(readState(wiringPull?.body ?? null), GHOST)?.kind === 'wait');
    expectThat(`#${core}: labels for every owner that owes a review`, JSON.stringify(labels(corePull as Pull)) === JSON.stringify([`needs:${USER}`, 'needs:security']), JSON.stringify(labels(corePull as Pull)));
    expectThat('the author text is kept above the map', corePull?.body?.startsWith('Opened by a turfwar e2e run.') ?? false);
  }

  console.log(`\n2. ${USER} approves #${core}`);
  await api(`/repos/${FULL}/pulls/${core}/reviews`, { method: 'POST', body: { event: 'APPROVE', body: 'Core looks right.' } });
  await until(`#${core} approved for @${USER}`, async () => status(readState((await getPull(core)).body), `@${USER}`)?.kind === 'ok');
  {
    const corePull = await getPull(core);
    const coreState = readState(corePull.body);
    expectThat(`#${core}: ${TEAM} partly approved, 1 of 2`, status(coreState, TEAM)?.kind === 'part' && status(coreState, TEAM)?.have === 1);
    expectThat(`#${core}: needs:${USER} label removed, needs:security kept`, JSON.stringify(labels(corePull)) === JSON.stringify(['needs:security']), JSON.stringify(labels(corePull)));
    const notes = await comments(core);
    expectThat(`#${core}: no comment for an approval`, notes.length === 0, String(notes.length));
    const wiringPull = await getPull(wiring);
    if (IMAGE_BRANCH) expectThat(`#${wiring}: the map is a picture, its links beside it`, /<details[^>]*><summary><picture>/.test(wiringPull.body ?? ''), wiringPull.body ?? '');
    else expectThat(`#${wiring}: the stack grid shows #${core} partly approved`, glyphBefore(wiringPull.body, 'part', `[1st (#${core})]`), wiringPull.body ?? '');
  }

  console.log(`\n3. ${USER} approves #${wiring}`);
  await api(`/repos/${FULL}/pulls/${wiring}/reviews`, { method: 'POST', body: { event: 'APPROVE' } });
  await until(`#${wiring} approved for @${USER}`, async () => status(readState((await getPull(wiring)).body), `@${USER}`)?.kind === 'ok');
  expectThat(`#${wiring}: the runbook still needs ${GHOST}`, status(readState((await getPull(wiring)).body), GHOST)?.kind === 'wait');

  console.log(`\n4. Amend bucket.go in #${core} and restack #${wiring} and #${docs}`);
  git(['checkout', '-q', branch('core')]);
  write('pkg/ratelimit/bucket.go', 'package ratelimit\n\ntype Bucket struct{ capacity, tokens int }\n\nfunc (b *Bucket) Take() bool {\n\tif b.tokens == 0 {\n\t\treturn false\n\t}\n\tb.tokens--\n\treturn true\n}\n');
  const core2 = commit('Token bucket core', true);
  const restack = (name: 'wiring' | 'docs', onto: string, old: string) => {
    git(['checkout', '-q', '-B', branch(name), onto]);
    const at = tick();
    git(['cherry-pick', old], { GIT_COMMITTER_DATE: at });
    git(['commit', '-q', '--amend', '--no-edit', `--date=${at}`], { GIT_COMMITTER_DATE: at });
    return git(['rev-parse', 'HEAD']);
  };
  const docsOld = git(['rev-parse', `refs/heads/${branch('docs')}`]);
  const wiring2 = restack('wiring', core2, wiring1);
  restack('docs', wiring2, docsOld);
  push(`+${branch('core')}:refs/heads/${branch('core')}`, `+${branch('wiring')}:refs/heads/${branch('wiring')}`, `+${branch('docs')}:refs/heads/${branch('docs')}`);
  void core1;
  await until(`#${core} stale for @${USER}`, async () => status(readState((await getPull(core)).body), `@${USER}`)?.kind === 'stale');
  {
    const corePull = await getPull(core);
    expectThat(`#${core}: bucket.go marked as changed since the approval`, (IMAGE_BRANCH ? /alt="pkg\/ratelimit\/bucket\.go[^"]*"[^]*?alt="changed since .* approved at [0-9a-f]{7} \(before a force-push\)"/ : /pkg\/ratelimit\/bucket\.go<\/samp>.*changed(?:<\/a>)? since .* approved at [0-9a-f]{7} \(before a force-push\)/).test(corePull.body ?? ''), corePull.body ?? '');
    expectThat(`#${core}: ${TEAM} still 1 of 2 (redis.yaml untouched)`, status(readState(corePull.body), TEAM)?.kind === 'part');
    expectThat(`#${core}: needs:${USER} label back`, labels(corePull).includes(`needs:${USER}`));
    const staleNotes = await comments(core);
    expectThat(`#${core}: one comment, for the approval that went stale`, staleNotes.length === 1 && (staleNotes[0]?.includes('no longer cover') ?? false), staleNotes.join('\n---\n'));
    expectThat(`#${wiring}: approval carried over the restack`, status(readState((await getPull(wiring)).body), `@${USER}`)?.kind === 'ok');
  }

  console.log('\n5. A refresh with nothing new writes nothing');
  const before = await Promise.all([core, wiring, docs].map(getPull));
  const notesBefore = await Promise.all([core, wiring, docs].map(comments));
  await dispatch('turfwar.yml', { pr: 'all' });
  await sleep(20_000);
  await settle();
  const after = await Promise.all([core, wiring, docs].map(getPull));
  const notesAfter = await Promise.all([core, wiring, docs].map(comments));
  expectThat('descriptions unchanged', before.every((pull, index) => pull.body === after[index]?.body));
  expectThat('no new notes', notesBefore.every((noteBodies, index) => noteBodies.length === notesAfter[index]?.length));

  console.log(`\n6. ${USER} approves #${core} again; the config drops the second required approval`);
  await api(`/repos/${FULL}/pulls/${core}/reviews`, { method: 'POST', body: { event: 'APPROVE', body: 'Re-checked bucket.go.' } });
  await until(`#${core} approved again`, async () => status(readState((await getPull(core)).body), `@${USER}`)?.kind === 'ok');
  expectThat(
    `#${wiring}: next to land is #${core}, waiting on ${TEAM} (1 of 2)`,
    IMAGE_BRANCH
      ? JSON.stringify(status(readState((await getPull(core)).body), TEAM)) === JSON.stringify({ kind: 'part', have: 1, need: 2 })
      : /turfwar-sandbox\/security(<\/samp>)? \(1 of 2\)/.test((await getPull(wiring)).body ?? ''),
  );
  git(['checkout', '-q', 'main']);
  write('.github/turfwar.yml', config(1));
  commit('One security approval is enough');
  push('main:main');
  await dispatch('turfwar.yml', { pr: 'all' });
  await until(`#${core} ready to merge`, async () =>
    IMAGE_BRANCH
      ? Object.values(readState((await getPull(core)).body)?.statuses ?? {}).every((s) => s.kind === 'ok')
      : ((await getPull(wiring)).body?.includes('ready to merge') ?? false),
  );
  expectThat(`#${core}: every group approved`, Object.values(readState((await getPull(core)).body)?.statuses ?? {}).every((s) => s.kind === 'ok'));
  expectThat(`#${core}: no needs: labels left`, labels(await getPull(core)).length === 0);

  console.log(`\n7. #${core} lands; GitHub retargets #${wiring} to main`);
  await api(`/repos/${FULL}/pulls/${core}/merge`, { method: 'PUT', body: { merge_method: 'merge' } });
  try {
    await until(`#${wiring} retargeted and refreshed`, async () => isNextToLand(await getPull(wiring), wiring), 3);
    expectThat('the retarget alone refreshed the stack', true);
  } catch {
    expectThat('the retarget alone refreshed the stack', false, 'no refresh after the base change; dispatching one');
    await dispatch('turfwar.yml', { pr: 'all' });
    await until(`#${wiring} refreshed`, async () => isNextToLand(await getPull(wiring), wiring));
  }
  {
    const wiringPull = await getPull(wiring);
    expectThat(`#${wiring}: base is main`, wiringPull.base.ref === 'main');
    expectThat(`#${wiring}: #${core} stays in the grid as merged`, IMAGE_BRANCH ? (readState(wiringPull.body)?.stack ?? []).includes(core) && wiringPull.body?.includes(`[1st (#${core})](https://github.com/${FULL}/pull/${core}`) === true : glyphBefore(wiringPull.body, 'merged', `[1st (#${core})](https://github.com/${FULL}/pull/${core} "Token bucket core")`), wiringPull.body ?? '');
    expectThat(`#${docs}: still in the stack`, JSON.stringify(readState((await getPull(docs)).body)?.stack) === JSON.stringify([core, wiring, docs]));
  }

  console.log(`\n${failures === 0 ? 'All checks passed' : `${failures} expectThat(s) failed`}. See https://github.com/${FULL}/pulls`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
