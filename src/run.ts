/**
 * One refresh: gather what GitHub knows about a pull request and the stack it sits in, rebuild
 * the map for every open pull request in that stack, and write what changed.
 */
import { CODEOWNERS_PATHS, type CodeownersFile, codeownerKey, ownersOf, parseCodeowners } from './codeowners.js';
import { type Config, defaultConfig, parseConfig } from './config.js';
import type { GitHub, IssueComment, OpenPull, PullInfo } from './github.js';
import { BranchImages, type ImageSink, branchRawUrl, publishImages } from './images.js';
import { PATH_SUFFIX_DEPTH, type PathSuffixCounts, countPathSuffixes, pathLabeler } from './pathLabel.js';
import {
  type LineStats,
  type PrData,
  type PrModel,
  type Review,
  type StackEntry,
  buildModel,
  statusesOf,
} from './model.js';
import { FILE_LABEL_CHARS, type FitPath, fitFileLabel, type MapState, differsMeaningfully, holdsMap, noteMark, readState, removeMap, renderMap, renderNote, spliceMap } from './render.js';

export interface Logger {
  info(message: string): void;
  warning(message: string): void;
}

export interface RunOptions {
  owner: string;
  repo: string;
  serverUrl: string;
  configPath: string;
  /** Compute and report, but write nothing to GitHub. */
  dryRun: boolean;
  now: () => Date;
  log: Logger;
  /** Where the action's own images are served from; null for emoji. */
  assetBaseUrl?: string | null;
  /**
   * A branch to publish generated images to (owner rows and the pills whose words change, drawn as
   * the mockup draws them). Null keeps the map Markdown alone.
   */
  imageBranch?: string | null;
}

export interface Outcome {
  number: number;
  isMapWritten: boolean;
  noteText: string | null;
  mapMarkdown: string;
}

/** The open pull requests chained base-to-head through `pull`, bottom first. */
export function chainOf(pull: { number: number; headRef: string; baseRef: string }, open: readonly OpenPull[]): number[] {
  const chain = [pull.number];
  const chainedNumbers = new Set(chain);
  let bottom = pull;
  for (;;) {
    const below = open.find((candidate) => candidate.headRef === bottom.baseRef && !chainedNumbers.has(candidate.number));
    if (!below) break;
    chain.unshift(below.number);
    chainedNumbers.add(below.number);
    bottom = below;
  }
  let top = pull;
  for (;;) {
    const above = open
      .filter((candidate) => candidate.baseRef === top.headRef && !chainedNumbers.has(candidate.number))
      .sort((a, b) => a.number - b.number)[0];
    if (!above) break;
    chain.push(above.number);
    chainedNumbers.add(above.number);
    top = above;
  }
  return chain;
}

/** Each reviewer's standing review: the last one that approved, requested changes or was dismissed. */
function standingReviews(reviews: readonly Review[]): Review[] {
  const byUser = new Map<string, Review>();
  for (const review of reviews) {
    if (review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    byUser.set(review.user.toLowerCase(), review);
  }
  return [...byUser.values()];
}

export async function refresh(github: GitHub, targets: readonly number[] | 'all', options: RunOptions): Promise<Outcome[]> {
  const open = await github.listOpenPulls();
  const numbers = targets === 'all' ? open.map((pull) => pull.number) : targets;
  const outcomes: Outcome[] = [];
  const refreshedNumbers = new Set<number>();
  const caches = new Caches(github, options);
  // A note is the business of the run its pull request started: an approval goes stale only through
  // a push to that pull request, and runs for one pull request take turns.
  const notesFor = new Set(numbers);
  for (const number of numbers) {
    if (refreshedNumbers.has(number)) continue;
    for (const outcome of await refreshStack(github, number, open, caches, options, notesFor)) {
      outcomes.push(outcome);
      refreshedNumbers.add(outcome.number);
    }
  }
  return outcomes;
}

/** Reads shared by every pull request in one run. */
class Caches {
  private readonly codeowners = new Map<string, Promise<CodeownersFile | null>>();
  private readonly configs = new Map<string, Promise<Config>>();
  private readonly teams = new Map<string, Promise<string[] | null>>();
  private readonly suffixes = new Map<string, Promise<PathSuffixCounts | null>>();

  constructor(
    private readonly github: GitHub,
    private readonly options: RunOptions,
  ) {}

  codeownersAt(ref: string): Promise<CodeownersFile | null> {
    let file = this.codeowners.get(ref);
    if (!file) {
      file = (async () => {
        for (const path of CODEOWNERS_PATHS) {
          const text = await this.github.getFileText(path, ref);
          if (text !== null) return parseCodeowners(text, path, ref);
        }
        return null;
      })();
      this.codeowners.set(ref, file);
    }
    return file;
  }

  configAt(ref: string): Promise<Config> {
    let config = this.configs.get(ref);
    if (!config) {
      config = (async () => {
        const { config: parsed, warnings } = parseConfig(
          await this.github.getFileText(this.options.configPath, ref),
          defaultConfig(this.options.assetBaseUrl ?? null),
        );
        for (const warning of warnings) this.options.log.warning(`${this.options.configPath}@${ref}: ${warning}`);
        return parsed;
      })();
      this.configs.set(ref, config);
    }
    return config;
  }

  /** How many files at a ref end with each path suffix: what tells a label `index.ts` names nothing. */
  suffixCountsAt(ref: string): Promise<PathSuffixCounts | null> {
    let counts = this.suffixes.get(ref);
    if (!counts) {
      counts = this.github.listTreePaths(ref).then((paths) => (paths ? countPathSuffixes(paths, PATH_SUFFIX_DEPTH) : null));
      this.suffixes.set(ref, counts);
    }
    return counts;
  }

  teamMembers(teamKey: string): Promise<string[] | null> {
    let members = this.teams.get(teamKey);
    if (!members) {
      const [org = '', slug = ''] = teamKey.slice(1).split('/');
      members = this.github.getTeamMembers(org, slug);
      this.teams.set(teamKey, members);
    }
    return members;
  }
}

async function loadPrData(github: GitHub, pull: PullInfo): Promise<PrData> {
  const [files, commits, { reviews, unresolvedByPath, firstUnresolvedUrlByPath }] = await Promise.all([
    github.listPullFiles(pull.number),
    github.listPullCommits(pull.number),
    github.getReviewsAndThreads(pull.number),
  ]);

  // Which files changed since each standing approval, by blob: a rebase that leaves a file alone
  // keeps its approval, an amend that touches it does not.
  const approvedShas = [
    ...new Set(
      standingReviews(reviews)
        .filter((review) => review.state === 'APPROVED' && review.commitId !== pull.headSha)
        .map((review) => review.commitId),
    ),
  ];
  const changedSince: Record<string, Record<string, LineStats | null>> = {};
  if (approvedShas.length > 0) {
    const paths = files.map((file) => file.path);
    const pairs = [pull.headSha, ...approvedShas].flatMap((sha) => paths.map((path) => ({ sha, path })));
    const blobs = await github.getBlobIds(pairs);
    await Promise.all(
      approvedShas.map(async (sha) => {
        const changed = paths.filter((path) => blobs.get(`${sha}:${path}`) !== blobs.get(`${pull.headSha}:${path}`));
        const stats = changed.length > 0 && commits.includes(sha) ? await github.compareFiles(sha, pull.headSha) : null;
        changedSince[sha] = Object.fromEntries(changed.map((path) => [path, stats?.[path] ?? null]));
      }),
    );
  }

  return {
    number: pull.number,
    title: pull.title,
    author: pull.author,
    headSha: pull.headSha,
    commits,
    files,
    reviews,
    unresolvedByPath,
    firstUnresolvedUrlByPath,
    changedSince,
  };
}

async function refreshStack(
  github: GitHub,
  number: number,
  open: readonly OpenPull[],
  caches: Caches,
  options: RunOptions,
  notesFor: ReadonlySet<number>,
): Promise<Outcome[]> {
  const trigger = await github.getPull(number);
  if (trigger.state !== 'open') {
    options.log.info(`#${number} is not open; nothing to do`);
    return [];
  }

  const chain = chainOf(trigger, open);
  const pulls = new Map<number, PullInfo>([[trigger.number, trigger]]);
  // Reads go out together; the client keeps a few in flight at a time (MAX_REQUESTS_IN_FLIGHT).
  await Promise.all(chain.filter((member) => !pulls.has(member)).map(async (member) => pulls.set(member, await github.getPull(member))));

  // A map lives in the description or in a comment of its own, whichever the config said when it
  // was written: read it from either.
  const comments = new Map<number, Promise<IssueComment[]>>();
  const commentsOf = (member: number) => {
    let listed = comments.get(member);
    if (!listed) comments.set(member, (listed = github.listComments(member)));
    return listed;
  };
  const mapCommentOf = async (member: number) => [...(await commentsOf(member))].reverse().find((comment) => holdsMap(comment.body)) ?? null;
  const previousState = async (pull: PullInfo) =>
    holdsMap(pull.body) ? readState(pull.body) : readState((await mapCommentOf(pull.number))?.body ?? null);

  // Merged pull requests drop out of the base-to-head chain; the maps remember them.
  const rememberedNumbers: number[] = [];
  const earlierStates = await Promise.all(chain.map((member) => previousState(pulls.get(member) as PullInfo)));
  for (const state of earlierStates) {
    for (const earlier of state?.stack ?? [])
      if (!chain.includes(earlier) && !rememberedNumbers.includes(earlier)) rememberedNumbers.push(earlier);
  }
  const mergedPulls = (await Promise.all(rememberedNumbers.map((earlier) => github.getPull(earlier)))).filter((pull) => pull.isMerged);
  const stackNumbers = [...mergedPulls.map((pull) => pull.number), ...chain];

  const models = new Map<number, { model: PrModel; config: Config; fitPath: FitPath }>();
  const built = await Promise.all(chain.map(async (member) => {
    const pull = pulls.get(member) as PullInfo;
    const [codeowners, config, data, suffixCounts] = await Promise.all([
      caches.codeownersAt(pull.baseRef),
      caches.configAt(pull.baseRef),
      loadPrData(github, pull),
      caches.suffixCountsAt(pull.baseRef),
    ]);
    if (!codeowners) options.log.warning(`#${member}: no CODEOWNERS on ${pull.baseRef}`);

    const teamKeys = new Set<string>();
    for (const file of data.files)
      for (const owner of (codeowners && ownersOf(codeowners, file.path)?.owners) || [])
        if (owner.kind === 'team') teamKeys.add(codeownerKey(owner).toLowerCase());
    const members = new Map<string, string[] | null>(
      await Promise.all([...teamKeys].map(async (key) => [key, (await caches.teamMembers(key)) ?? config.teams[key] ?? null] as const)),
    );

    const model = buildModel(data, codeowners, {
      // CODEOWNERS asks one approval of an owner group; turfwar asks no more.
      required: () => 1,
      membersOf: (teamKey) => members.get(teamKey) ?? config.teams[teamKey] ?? null,
    });
    const label = pathLabeler(data.files.map((file) => file.path), suffixCounts);
    return [member, { model, config, fitPath: (path: string) => fitFileLabel(label(path), FILE_LABEL_CHARS) }] as const;
  }));
  for (const [member, value] of built) models.set(member, value);

  const entries: StackEntry[] = [];
  for (const member of stackNumbers) {
    const built = models.get(member);
    if (built) {
      entries.push({ number: member, title: built.model.title, state: 'open', statuses: statusesOf(built.model) });
      continue;
    }
    const pull = mergedPulls.find((candidate) => candidate.number === member) as PullInfo;
    entries.push({ number: member, title: pull.title, state: 'merged', statuses: (await previousState(pull))?.statuses ?? {} });
  }

  const now = options.now();
  const renderAll = (images: ImageSink | null) =>
    new Map(
      chain.map((member) => {
        const { model, config, fitPath } = models.get(member) as { model: PrModel; config: Config; fitPath: FitPath };
        const state: MapState = { v: 1, head: model.headSha, stack: stackNumbers, statuses: statusesOf(model) };
        const context = {
          owner: options.owner,
          repo: options.repo,
          serverUrl: options.serverUrl,
          config,
          stack: stackNumbers.length > 1 ? entries : null,
          now,
          images,
          fitPath,
        };
        return [member, renderMap(model, state, context)];
      }),
    );

  // Images first: a description must never link to one that is not on the branch yet.
  let maps = renderAll(null);
  if (options.imageBranch && !options.dryRun) {
    const images = new BranchImages(branchRawUrl(options.serverUrl, options.owner, options.repo, options.imageBranch));
    const drawnMaps = renderAll(images);
    try {
      await publishImages(github, options.imageBranch, images.files);
      maps = drawnMaps;
    } catch (error) {
      options.log.warning(`could not publish images to ${options.imageBranch}, writing the map as Markdown: ${String(error)}`);
    }
  }

  const outcomes: Outcome[] = [];
  for (const member of chain) {
    const pull = pulls.get(member) as PullInfo;
    const { model, config } = models.get(member) as { model: PrModel; config: Config; fitPath: FitPath };
    const statuses = statusesOf(model);
    const mapMarkdown = maps.get(member) as string;
    const outcome: Outcome = { number: member, isMapWritten: false, noteText: null, mapMarkdown };

    // GitHub's timeline already shows approvals, dismissals and pushes. What it does not show is an
    // approval that no longer covers the files: the one change worth a comment, once per head.
    const staleGroups = model.groups.filter((group) => group.kind === 'stale');
    if (config.notes && notesFor.has(member) && (await previousState(pull)) && staleGroups.length > 0) {
      const earlier = (await commentsOf(member)).map((comment) => comment.body).join('\n');
      const unnoted = staleGroups.filter((group) => !earlier.includes(noteMark(model.headSha, group.key)));
      // The note goes up before the map is written: a map comment that is reposted, or posted for
      // the first time, lands below it; one edited in place stays above.
      const mapIs = config.prDescription.enabled
        ? 'in the description'
        : config.comment.bump || !(await mapCommentOf(member))
          ? 'in the comment below'
          : 'in the comment above';
      if (unnoted.length > 0) outcome.noteText = renderNote(model, unnoted, config, mapIs);
    }

    if (!options.dryRun) {
      try {
        // A note first: in a comment, the map then comes after it.
        if (outcome.noteText) await github.createComment(member, outcome.noteText);
        // In the description, or taken out of it when the config moved it away.
        const wantedBody = (current: string | null) =>
          config.prDescription.enabled
            ? spliceMap(current, mapMarkdown, config.prDescription.placement)
            : holdsMap(current)
              ? removeMap(current ?? '')
              : current;
        const wantedThen = wantedBody(pull.body);
        if (wantedThen !== null && differsMeaningfully(pull.body, wantedThen)) {
          // The description was read seconds ago, and its author or another app may have edited it
          // since: splice into what it says now, so that only the map changes. GitHub has no
          // conditional write; this narrows the window to one request.
          const current = (await github.getPull(member)).body;
          const wantedNow = wantedBody(current);
          if (wantedNow !== null && differsMeaningfully(current, wantedNow)) {
            await github.updatePullBody(member, wantedNow);
            outcome.isMapWritten = true;
          }
        }
        const mapComment = await mapCommentOf(member);
        if (config.comment.enabled) {
          if (!mapComment) {
            await github.createComment(member, mapMarkdown);
            outcome.isMapWritten = true;
          } else if (differsMeaningfully(mapComment.body, mapMarkdown)) {
            if (config.comment.bump) {
              // Posted anew so the map is the latest comment; the old one goes once the new one is
              // up, so that a failed delete leaves two maps rather than none.
              await github.createComment(member, mapMarkdown);
              await github.deleteComment(mapComment.id);
            } else {
              await github.updateComment(mapComment.id, mapMarkdown);
            }
            outcome.isMapWritten = true;
          }
        } else if (mapComment) {
          await github.deleteComment(mapComment.id);
        }
      } catch (error) {
        options.log.warning(`#${member}: could not write to the pull request: ${String(error)}`);
      }
    }
    outcomes.push(outcome);
  }
  return outcomes;
}
