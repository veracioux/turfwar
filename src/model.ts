/**
 * The pure core: who owns what in a pull request, and where each owner group's review stands.
 *
 * No I/O here. `run.ts` gathers a {@link PrData} from GitHub; everything below is a function of it,
 * which keeps every rule testable from a table.
 */
import { type CodeownerRef, type CodeownersFile, codeownerKey, ownersOf } from './codeowners.js';

/** Where an owner group stands. `part`: some approvals in, fewer than required. */
export type Kind = 'ok' | 'part' | 'stale' | 'wait';

export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';

export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface Review {
  user: string;
  state: ReviewState;
  /** The head commit the review was submitted against. */
  commitId: string;
  submittedAt: string;
  /** Team keys (`@org/slug`) GitHub says the review was made on behalf of. */
  onBehalfOf: readonly string[];
}

export interface LineStats {
  additions: number;
  deletions: number;
}

export interface PrData {
  number: number;
  title: string;
  /** Who opened the pull request: never a reviewer of it. */
  author?: string | null;
  headSha: string;
  /** The pull request's commits, oldest first. */
  commits: readonly string[];
  files: readonly PrFile[];
  /** Every submitted review, oldest first. */
  reviews: readonly Review[];
  unresolvedByPath: Readonly<Record<string, number>>;
  /** Per path, the first comment of its oldest unresolved thread; may be missing. */
  firstUnresolvedUrlByPath?: Readonly<Record<string, string>>;
  /**
   * For each commit an approval was given at, other than the head: the pull request's paths whose
   * content at the head differs from that commit. The value is the change since then, or null when
   * it could not be measured (the commit is no longer in the branch's history).
   */
  changedSince: Readonly<Record<string, Readonly<Record<string, LineStats | null>>>>;
}

export interface Settings {
  /** Approvals an owner group needs. */
  required(groupKey: string): number;
  /** Logins in a team (`@org/slug`, lower case), or null when membership is unknown. */
  membersOf(teamKey: string): readonly string[] | null;
}

export interface FileView extends PrFile {
  unresolvedThreads: number;
  /** Where the first of them is, when known. */
  firstUnresolvedUrl: string | null;
  /** Set on a stale group's files that changed after its latest approval. */
  changeSinceApproval: null | {
    by: string;
    since: string;
    /** The approved commit, and whether it is still in the branch (no force-push since). */
    sha: string;
    isInBranch: boolean;
    stats: LineStats | null;
  };
}

export interface Approval {
  user: string;
  /** The approved commit, relative to the head: `HEAD`, `HEAD~2`, or a short SHA. */
  approvedAt: string;
  fresh: boolean;
  /** Given before a force-push or restack, and still covering every file. */
  isCarried: boolean;
}

export interface GroupView {
  /** The owners as CODEOWNERS lists them, space-separated: the group's identity. */
  key: string;
  owners: readonly string[];
  kind: Kind;
  have: number;
  need: number;
  approvals: readonly Approval[];
  changesRequestedBy: readonly string[];
  /** Teams in this group whose members could not be read. */
  teamsWithUnknownMembers: readonly string[];
  /**
   * Logins that can approve for the group, as far as known: its listed users and known team members,
   * other than the pull request's author.
   */
  reviewers: readonly string[];
  /**
   * The one person who can still move the group on, when there is exactly one: an owner who is a
   * person, a team of one, a team of two with the author in it, or the last member left for a
   * required approval. Null when the group is approved, or the people are more or not known.
   */
  soleReviewer: string | null;
  files: readonly FileView[];
}

export interface PrModel {
  number: number;
  title: string;
  headSha: string;
  groups: readonly GroupView[];
  unownedFiles: readonly PrFile[];
}

export interface GroupStatus {
  kind: Kind;
  have: number;
  need: number;
}

const lower = (value: string) => value.toLowerCase();

/** `HEAD`, `HEAD~n`, or the short SHA of a commit no longer in the branch. */
export function relativeRef(sha: string, head: string, commits: readonly string[]): string {
  if (sha === head) return 'HEAD';
  const index = commits.indexOf(sha);
  if (index === -1) return sha.slice(0, 7);
  return `HEAD~${commits.length - 1 - index}`;
}

function eligible(review: Review, owners: readonly CodeownerRef[], settings: Settings): boolean {
  const user = lower(review.user);
  const onBehalfOf = review.onBehalfOf.map(lower);
  return owners.some((owner) => {
    if (owner.kind === 'user') return lower(owner.login) === user;
    if (owner.kind !== 'team') return false;
    const key = lower(codeownerKey(owner));
    if (onBehalfOf.includes(key)) return true;
    return settings.membersOf(key)?.some((member) => lower(member) === user) ?? false;
  });
}

/** Each reviewer's standing review: a later approval or change request replaces an earlier one. */
function standingReviews(reviews: readonly Review[]): Review[] {
  const byUser = new Map<string, Review>();
  for (const review of reviews) {
    if (review.state === 'COMMENTED' || review.state === 'PENDING') continue;
    byUser.set(lower(review.user), review);
  }
  return [...byUser.values()];
}

export function buildModel(data: PrData, codeowners: CodeownersFile | null, settings: Settings): PrModel {
  const groups = new Map<string, { owners: CodeownerRef[]; files: PrFile[] }>();
  const unownedFiles: PrFile[] = [];
  for (const file of data.files) {
    const rule = codeowners ? ownersOf(codeowners, file.path) : null;
    if (!rule || rule.owners.length === 0) {
      unownedFiles.push(file);
      continue;
    }
    const key = rule.owners.map(codeownerKey).join(' ');
    const group = groups.get(key);
    if (group) group.files.push(file);
    else groups.set(key, { owners: [...rule.owners], files: [file] });
  }

  const standing = standingReviews(data.reviews);
  const views: GroupView[] = [];
  for (const [key, { owners, files }] of groups) {
    const paths = files.map((file) => file.path);
    const changedAt = (sha: string): string[] => {
      if (sha === data.headSha) return [];
      const changed = data.changedSince[sha];
      // Not measured: assume the worst rather than vouch for an approval we could not check.
      if (!changed) return paths;
      return paths.filter((path) => path in changed);
    };

    const approved = standing
      .filter((review) => review.state === 'APPROVED' && eligible(review, owners, settings))
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    const approvals = approved.map((review) => ({
      review,
      changed: changedAt(review.commitId),
    }));
    const fresh = approvals.filter((approval) => approval.changed.length === 0);
    const need = Math.max(1, settings.required(key));
    const kind: Kind =
      fresh.length >= need ? 'ok' : fresh.length > 0 ? 'part' : approvals.length > 0 ? 'stale' : 'wait';

    // A stale group marks the files its most recent approval no longer covers.
    const latestStale = kind === 'stale' ? approvals[approvals.length - 1] : undefined;
    const changedPaths = new Set(latestStale?.changed ?? []);
    const fileViews: FileView[] = files.map((file) => ({
      ...file,
      unresolvedThreads: data.unresolvedByPath[file.path] ?? 0,
      firstUnresolvedUrl: data.firstUnresolvedUrlByPath?.[file.path] ?? null,
      changeSinceApproval:
        latestStale && changedPaths.has(file.path)
          ? {
              by: latestStale.review.user,
              since: relativeRef(latestStale.review.commitId, data.headSha, data.commits),
              sha: latestStale.review.commitId,
              isInBranch: data.commits.includes(latestStale.review.commitId),
              stats: data.changedSince[latestStale.review.commitId]?.[file.path] ?? null,
            }
          : null,
    }));

    const author = data.author?.toLowerCase();
    // Logins are case-insensitive: `@Lee` in CODEOWNERS and `lee` in a team are one person, named
    // as first listed.
    const byLogin = new Map<string, string>();
    for (const owner of owners) {
      const logins = owner.kind === 'user' ? [owner.login] : owner.kind === 'team' ? (settings.membersOf(lower(codeownerKey(owner))) ?? []) : [];
      for (const login of logins) if (!byLogin.has(lower(login))) byLogin.set(lower(login), login);
    }
    const reviewers = [...byLogin.values()].filter((login) => login.toLowerCase() !== author);
    const unknownTeams = owners
      .filter((owner) => owner.kind === 'team' && settings.membersOf(lower(codeownerKey(owner))) === null)
      .map(codeownerKey);
    views.push({
      key,
      owners: owners.map(codeownerKey),
      kind,
      have: fresh.length,
      need,
      approvals: approvals.map(({ review, changed }) => ({
        user: review.user,
        approvedAt: relativeRef(review.commitId, data.headSha, data.commits),
        fresh: changed.length === 0,
        isCarried:
          changed.length === 0 && review.commitId !== data.headSha && !data.commits.includes(review.commitId),
      })),
      changesRequestedBy: standing
        .filter((review) => review.state === 'CHANGES_REQUESTED' && eligible(review, owners, settings))
        .map((review) => review.user),
      reviewers,
      soleReviewer: soleReviewerOf(kind, reviewers, fresh.map(({ review }) => review.user), unknownTeams.length > 0),
      teamsWithUnknownMembers: unknownTeams,
      files: fileViews,
    });
  }

  return { number: data.number, title: data.title, headSha: data.headSha, groups: views, unownedFiles };
}

/** See {@link GroupView.soleReviewer}. */
function soleReviewerOf(kind: Kind, reviewers: readonly string[], freshApprovers: readonly string[], isMembershipUnknown: boolean): string | null {
  if (kind === 'ok' || isMembershipUnknown) return null;
  const approved = new Set(freshApprovers.map((login) => login.toLowerCase()));
  const left = reviewers.filter((login) => !approved.has(login.toLowerCase()));
  return left.length === 1 ? (left[0] as string) : null;
}

export function statusesOf(model: PrModel): Record<string, GroupStatus> {
  return Object.fromEntries(
    model.groups.map((group) => [group.key, { kind: group.kind, have: group.have, need: group.need }]),
  );
}

// ---------------------------------------------------------------------------------------------
// Stacks

export interface StackEntry {
  number: number;
  title: string;
  state: 'open' | 'merged';
  statuses: Readonly<Record<string, GroupStatus>>;
}

export type Level = 'full' | 'part' | 'none';

/** Where a whole pull request stands: every group approved, some, or none. */
export function levelOf(statuses: Readonly<Record<string, GroupStatus>>): Level {
  const kinds = Object.values(statuses).map((status) => status.kind);
  if (kinds.every((kind) => kind === 'ok')) return 'full';
  return kinds.some((kind) => kind !== 'wait') ? 'part' : 'none';
}

export function ordinal(position: number): string {
  const tens = position % 100;
  if (tens >= 11 && tens <= 13) return `${position}th`;
  const suffix = ['th', 'st', 'nd', 'rd'][position % 10] ?? 'th';
  return `${position}${position % 10 > 3 ? 'th' : suffix}`;
}

/** A mark the stack grid can show: the legend lists only those it does. */
export type GridMark = 'everyGroup' | Kind | 'merged' | 'noFiles';

/** The marks a stack grid shows: its column heads (a pull request's level) and its cells (a group's status). */
export function gridMarks(entries: readonly StackEntry[]): Set<GridMark> {
  const marks = new Set<GridMark>();
  const rows = stackRows(entries);
  for (const entry of entries) {
    if (entry.state === 'merged') marks.add('merged');
    else marks.add({ full: 'everyGroup', part: 'part', none: 'wait' }[levelOf(entry.statuses)] as GridMark);
    for (const key of rows) marks.add(entry.statuses[key]?.kind ?? 'noFiles');
  }
  return marks;
}

/** The grid's rows: every owner group in the stack, in the order they first appear bottom to top. */
export function stackRows(entries: readonly StackEntry[]): string[] {
  const rows: string[] = [];
  for (const entry of entries) for (const key of Object.keys(entry.statuses)) if (!rows.includes(key)) rows.push(key);
  return rows;
}

// ---------------------------------------------------------------------------------------------
// Transitions, for the change notes

export interface Transition {
  key: string;
  from: GroupStatus | null;
  to: GroupStatus | null;
}

const sameStatus = (a: GroupStatus | null | undefined, b: GroupStatus | null | undefined) =>
  (a?.kind ?? null) === (b?.kind ?? null) && (a?.have ?? 0) === (b?.have ?? 0) && (a?.need ?? 0) === (b?.need ?? 0);

export function transitions(
  previous: Readonly<Record<string, GroupStatus>>,
  next: Readonly<Record<string, GroupStatus>>,
): Transition[] {
  const keys = [...new Set([...Object.keys(next), ...Object.keys(previous)])];
  return keys
    .filter((key) => !sameStatus(previous[key], next[key]))
    .map((key) => ({ key, from: previous[key] ?? null, to: next[key] ?? null }));
}
