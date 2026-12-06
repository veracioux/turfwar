/**
 * The action's entry point: work out which pull requests an event concerns, refresh them, and
 * report. turfwar is advisory: a failure is logged as a warning and the job still succeeds.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { HttpGitHub } from './github.js';
import { type Logger, refresh } from './run.js';

const escapeCommand = (text: string) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

const log: Logger = {
  info: (message) => console.log(message),
  warning: (message) => console.log(`::warning::${escapeCommand(message)}`),
};

const input = (name: string): string => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();

interface EventPayload {
  action?: string;
  changes?: { base?: unknown };
  pull_request?: { number: number };
}

/** The pull requests an event is about, `'all'`, or null when it is not for turfwar. */
export function targetsFor(eventName: string, payload: EventPayload, prInput: string): number[] | 'all' | null {
  if (prInput) {
    if (prInput === 'all') return 'all';
    const numbers = prInput.split(/[\s,]+/).filter(Boolean).map(Number);
    return numbers.every((number) => Number.isInteger(number) && number > 0) ? numbers : null;
  }
  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      if (payload.action === 'closed') return null;
      // turfwar's own description edits come back as `edited`; only a new base matters.
      if (payload.action === 'edited' && !payload.changes?.base) return null;
      return payload.pull_request ? [payload.pull_request.number] : null;
    case 'pull_request_review':
    case 'pull_request_review_comment':
    case 'pull_request_review_thread':
      return payload.pull_request ? [payload.pull_request.number] : null;
    case 'workflow_dispatch':
    case 'schedule':
      return 'all';
    default:
      return null;
  }
}

/** The action's own `assets/glyphs/`, when it runs as `uses: owner/repo@ref` from a public repository. */
export function assetBaseUrl(env: Record<string, string | undefined>): string | null {
  const repository = env.GITHUB_ACTION_REPOSITORY;
  const ref = env.GITHUB_ACTION_REF;
  if (!repository || !ref) return null;
  return `https://raw.githubusercontent.com/${repository}/${ref}/assets/glyphs`;
}

async function main(): Promise<void> {
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';
  const payload = (process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {}) as EventPayload;
  const targets = targetsFor(eventName, payload, input('pr'));
  if (targets === null) {
    log.info(`Nothing to do for ${eventName}${payload.action ? `.${payload.action}` : ''}`);
    return;
  }

  const [owner = '', repo = ''] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
  const apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const github = new HttpGitHub(input('token'), owner, repo, apiUrl, process.env.GITHUB_GRAPHQL_URL ?? `${apiUrl}/graphql`);
  const outcomes = await refresh(github, targets, {
    owner,
    repo,
    serverUrl: process.env.GITHUB_SERVER_URL ?? 'https://github.com',
    configPath: input('config') || '.github/turfwar.yml',
    dryRun: input('dry-run') === 'true',
    now: () => new Date(),
    log,
    assetBaseUrl: assetBaseUrl(process.env),
    imageBranch: input('image-branch') || null,
  });

  const summary = outcomes.map((outcome) => {
    const writes = [
      outcome.isBodyUpdated ? 'map updated' : 'map unchanged',
      outcome.labelsAdded.length ? `labels added: ${outcome.labelsAdded.join(', ')}` : '',
      outcome.labelsRemoved.length ? `labels removed: ${outcome.labelsRemoved.join(', ')}` : '',
      outcome.noteText ? 'note posted' : '',
    ].filter(Boolean);
    log.info(`#${outcome.number}: ${writes.join('; ')}`);
    return `## #${outcome.number}\n\n${writes.join(' · ')}\n\n${outcome.mapMarkdown}\n`;
  });
  if (process.env.GITHUB_STEP_SUMMARY && summary.length > 0)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);
}

if (import.meta.main ?? process.argv[1]?.endsWith('index.mjs')) {
  main().catch((error: unknown) => {
    log.warning(`turfwar failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  });
}
