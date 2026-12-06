/**
 * An in-memory GitHub for the run tests: pull requests, file contents, blobs and comparisons as
 * plain data, and a log of every write.
 */
import type { GitHub, IssueComment, OpenPull, PullInfo, ReviewsAndThreads } from '../src/github.js';
import { GitHubError } from '../src/github.js';
import type { LineStats, PrFile, Review } from '../src/model.js';

export interface FakePull extends PullInfo {
  files: PrFile[];
  commits: string[];
  reviews: Review[];
  unresolvedByPath: Record<string, number>;
  firstUnresolvedUrlByPath: Record<string, string>;
}

export type Write =
  | { kind: 'body'; number: number; body: string }
  | { kind: 'addLabels'; number: number; labels: string[] }
  | { kind: 'removeLabel'; number: number; label: string }
  | { kind: 'comment'; number: number; body: string }
  | { kind: 'deleteComment'; number: number; id: number }
  | { kind: 'editComment'; number: number; id: number; body: string }
  | { kind: 'branch'; branch: string; files: string[] };

export class FakeGitHub implements GitHub {
  readonly pulls = new Map<number, FakePull>();
  /** Text of files per ref (branch name or SHA). */
  readonly textByRef = new Map<string, Record<string, string>>();
  /** Blob id per `${sha}:${path}`. */
  readonly blobs = new Map<string, string>();
  readonly comparisons = new Map<string, Record<string, LineStats>>();
  readonly teams = new Map<string, string[] | null>();
  /** Every file path at a ref, for path labels; a ref missing here lists as too large. */
  readonly treePaths = new Map<string, string[]>();
  readonly writes: Write[] = [];
  /** Comments per pull request, oldest first. */
  readonly comments = new Map<number, IssueComment[]>();
  private nextCommentId = 1;
  /** Make the next write to a pull request fail with this status. */
  refuseWritesWith: number | null = null;
  /** Make pushes to a branch fail with this status. */
  refuseBranchWith: number | null = null;
  /** Branch name to its head commit; commit to tree; tree to file name and content. */
  readonly branches = new Map<string, string>();
  readonly commits = new Map<string, { tree: string; parents: readonly string[] }>();
  readonly trees = new Map<string, Map<string, string>>();
  private readonly gitBlobs = new Map<string, string>();
  private objectCount = 0;
  private nextId = (prefix: string) => `${prefix}${(this.objectCount++).toString().padStart(6, '0')}`;

  addPull(pull: Partial<FakePull> & Pick<FakePull, 'number' | 'headRef' | 'baseRef' | 'headSha'>): FakePull {
    const full: FakePull = {
      title: `PR ${pull.number}`,
      author: 'pat',
      body: null,
      state: 'open',
      isMerged: false,
      labels: [],
      files: [],
      commits: [pull.headSha],
      reviews: [],
      unresolvedByPath: {},
      firstUnresolvedUrlByPath: {},
      ...pull,
    };
    this.pulls.set(full.number, full);
    return full;
  }

  private pull(number: number): FakePull {
    const pull = this.pulls.get(number);
    if (!pull) throw new GitHubError(404, `no pull ${number}`);
    return pull;
  }

  private guardWrite(): void {
    if (this.refuseWritesWith !== null) throw new GitHubError(this.refuseWritesWith, 'refused');
  }

  async getPull(number: number): Promise<PullInfo> {
    const { files: _files, commits: _commits, reviews: _reviews, unresolvedByPath: _threads, firstUnresolvedUrlByPath: _threadUrls, ...info } = this.pull(number);
    return { ...info, labels: [...info.labels] };
  }

  async listPullFiles(number: number): Promise<PrFile[]> {
    return this.pull(number).files;
  }

  async listPullCommits(number: number): Promise<string[]> {
    return this.pull(number).commits;
  }

  async getReviewsAndThreads(number: number): Promise<ReviewsAndThreads> {
    const pull = this.pull(number);
    return { reviews: pull.reviews, unresolvedByPath: pull.unresolvedByPath, firstUnresolvedUrlByPath: pull.firstUnresolvedUrlByPath };
  }

  async getFileText(path: string, ref: string): Promise<string | null> {
    return this.textByRef.get(ref)?.[path] ?? null;
  }

  async getTeamMembers(org: string, slug: string): Promise<string[] | null> {
    return this.teams.get(`@${org}/${slug}`.toLowerCase()) ?? null;
  }

  async getBlobIds(pairs: readonly { sha: string; path: string }[]): Promise<Map<string, string | null>> {
    return new Map(pairs.map(({ sha, path }) => [`${sha}:${path}`, this.blobs.get(`${sha}:${path}`) ?? null]));
  }

  async compareFiles(base: string, head: string): Promise<Record<string, LineStats> | null> {
    return this.comparisons.get(`${base}...${head}`) ?? null;
  }

  async listOpenPulls(): Promise<OpenPull[]> {
    return [...this.pulls.values()]
      .filter((pull) => pull.state === 'open')
      .map((pull) => ({ number: pull.number, headRef: pull.headRef, baseRef: pull.baseRef }));
  }

  async updatePullBody(number: number, body: string): Promise<void> {
    this.guardWrite();
    this.pull(number).body = body;
    this.writes.push({ kind: 'body', number, body });
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    this.guardWrite();
    const pull = this.pull(number);
    pull.labels = [...new Set([...pull.labels, ...labels])];
    this.writes.push({ kind: 'addLabels', number, labels });
  }

  async removeLabel(number: number, label: string): Promise<void> {
    this.guardWrite();
    const pull = this.pull(number);
    pull.labels = pull.labels.filter((currentLabel) => currentLabel !== label);
    this.writes.push({ kind: 'removeLabel', number, label });
  }

  async createComment(number: number, body: string): Promise<void> {
    this.guardWrite();
    this.comments.set(number, [...(this.comments.get(number) ?? []), { id: this.nextCommentId++, body }]);
    this.writes.push({ kind: 'comment', number, body });
  }

  async updateComment(id: number, body: string): Promise<void> {
    this.guardWrite();
    for (const [number, comments] of this.comments) {
      const comment = comments.find((candidate) => candidate.id === id);
      if (!comment) continue;
      comment.body = body;
      this.writes.push({ kind: 'editComment', number, id, body });
      return;
    }
    throw new GitHubError(404, `no comment ${id}`);
  }

  async deleteComment(id: number): Promise<void> {
    this.guardWrite();
    for (const [number, comments] of this.comments) {
      if (!comments.some((comment) => comment.id === id)) continue;
      this.comments.set(number, comments.filter((comment) => comment.id !== id));
      this.writes.push({ kind: 'deleteComment', number, id });
      return;
    }
    throw new GitHubError(404, `no comment ${id}`);
  }

  async listTreePaths(ref: string): Promise<string[] | null> {
    return this.treePaths.get(ref) ?? null;
  }

  async listComments(number: number): Promise<IssueComment[]> {
    return [...(this.comments.get(number) ?? [])];
  }

  async getBranchHead(branch: string): Promise<{ commit: string; tree: string } | null> {
    const commit = this.branches.get(branch);
    return commit ? { commit, tree: (this.commits.get(commit) as { tree: string }).tree } : null;
  }

  async listTreeNames(tree: string): Promise<Set<string>> {
    return new Set(this.trees.get(tree)?.keys() ?? []);
  }

  async createBlob(content: string): Promise<string> {
    const sha = this.nextId('blob');
    this.gitBlobs.set(sha, content);
    return sha;
  }

  async createTree(base: string | null, files: readonly { path: string; sha: string }[]): Promise<string> {
    const entries = new Map(base ? this.trees.get(base) : []);
    for (const file of files) entries.set(file.path, this.gitBlobs.get(file.sha) as string);
    const sha = this.nextId('tree');
    this.trees.set(sha, entries);
    return sha;
  }

  async createCommit(_message: string, tree: string, parents: readonly string[]): Promise<string> {
    const sha = this.nextId('commit');
    this.commits.set(sha, { tree, parents });
    return sha;
  }

  async setBranch(branch: string, commit: string, create: boolean): Promise<void> {
    if (this.refuseBranchWith !== null) throw new GitHubError(this.refuseBranchWith, 'refused');
    if (create === this.branches.has(branch)) throw new GitHubError(422, create ? 'exists' : 'missing');
    const parents = this.commits.get(commit)?.parents ?? [];
    const current = this.branches.get(branch);
    if (current && !parents.includes(current)) throw new GitHubError(422, 'not a fast-forward');
    this.branches.set(branch, commit);
    this.writes.push({ kind: 'branch', branch, files: [...(this.trees.get(this.commits.get(commit)?.tree ?? '')?.keys() ?? [])] });
  }

  /** The files on a branch, name to content. */
  filesOn(branch: string): Map<string, string> {
    const commit = this.branches.get(branch);
    return new Map(commit ? this.trees.get(this.commits.get(commit)?.tree ?? '') : []);
  }
}
