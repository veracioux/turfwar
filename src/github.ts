/**
 * The GitHub calls turfwar makes, behind an interface the tests replace with an in-memory fake.
 */
import type { LineStats, PrFile, Review, ReviewState } from './model.js';

export interface PullInfo {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  isMerged: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  /** Who opened it; null for a deleted account. */
  author: string | null;
}

export interface OpenPull {
  number: number;
  headRef: string;
  baseRef: string;
}

export interface ReviewsAndThreads {
  reviews: Review[];
  unresolvedByPath: Record<string, number>;
  /** Per path, the first comment of its oldest unresolved thread. */
  firstUnresolvedUrlByPath: Record<string, string>;
}

export interface IssueComment {
  id: number;
  body: string;
}

export interface GitHub {
  getPull(number: number): Promise<PullInfo>;
  listPullFiles(number: number): Promise<PrFile[]>;
  /** The pull request's commit SHAs, oldest first. */
  listPullCommits(number: number): Promise<string[]>;
  getReviewsAndThreads(number: number): Promise<ReviewsAndThreads>;
  /** A file's text at a ref, or null when it does not exist there. */
  getFileText(path: string, ref: string): Promise<string | null>;
  /** A team's member logins, or null when this token may not read them. */
  getTeamMembers(org: string, slug: string): Promise<string[] | null>;
  /** Blob ids of paths at commits: `${sha}:${path}` to the id, or null where the path is absent. */
  getBlobIds(pairs: readonly { sha: string; path: string }[]): Promise<Map<string, string | null>>;
  /** Per-file line changes from `base` to `head`, when `base` is an ancestor of `head`. */
  compareFiles(base: string, head: string): Promise<Record<string, LineStats> | null>;
  listOpenPulls(): Promise<OpenPull[]>;
  updatePullBody(number: number, body: string): Promise<void>;
  createComment(number: number, body: string): Promise<void>;
  /** Every file path in the tree at a ref, or null when the tree is too large to list whole. */
  listTreePaths(ref: string): Promise<string[] | null>;
  /** A pull request's comments, oldest first. */
  listComments(number: number): Promise<IssueComment[]>;
  updateComment(id: number, body: string): Promise<void>;
  deleteComment(id: number): Promise<void>;
  /** A branch's head commit and its tree, or null when the branch does not exist. */
  getBranchHead(branch: string): Promise<{ commit: string; tree: string } | null>;
  /** The names at the top of a tree. */
  listTreeNames(tree: string): Promise<Set<string>>;
  createBlob(content: string): Promise<string>;
  /** A tree of `base` plus the given files; with no base, just the files. */
  createTree(base: string | null, files: readonly { path: string; sha: string }[]): Promise<string>;
  createCommit(message: string, tree: string, parents: readonly string[]): Promise<string>;
  /** Point a branch at a commit: create it, or move it forward (never forced). */
  setBranch(branch: string, commit: string, create: boolean): Promise<void>;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface RestOptions {
  method?: string;
  body?: unknown;
}

const REVIEW_STATES = new Set<ReviewState>(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']);

/** How many requests may be in flight at once: GitHub asks clients to keep concurrency low. */
export const MAX_REQUESTS_IN_FLIGHT = 6;

/** A counting semaphore: `run` waits for a free slot. */
class Slots {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(count: number) {
    this.free = count;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/** The real thing: REST and GraphQL over `fetch`, with the workflow's token. */
export class HttpGitHub implements GitHub {
  private readonly slots = new Slots(MAX_REQUESTS_IN_FLIGHT);

  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly repo: string,
    private readonly apiUrl = 'https://api.github.com',
    private readonly graphqlUrl = `${apiUrl}/graphql`,
  ) {}

  private request(url: string, options: RestOptions = {}): Promise<Response> {
    return this.slots.run(() => this.send(url, options));
  }

  private async send(url: string, options: RestOptions): Promise<Response> {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'turfwar',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new GitHubError(response.status, `${options.method ?? 'GET'} ${url} → ${response.status}: ${text.slice(0, 300)}`);
    }
    return response;
  }

  private repoUrl(path: string): string {
    return `${this.apiUrl}/repos/${this.owner}/${this.repo}${path}`;
  }

  private async rest<T>(path: string, options: RestOptions = {}): Promise<T> {
    const response = await this.request(this.repoUrl(path), options);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }

  /** Every page of a list endpoint. */
  private async paginate<T>(url: string, limit = 3000): Promise<T[]> {
    const pageItems: T[] = [];
    let next: string | null = url.includes('?') ? `${url}&per_page=100` : `${url}?per_page=100`;
    while (next && pageItems.length < limit) {
      const response = await this.request(next);
      pageItems.push(...((await response.json()) as T[]));
      next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
    }
    return pageItems;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await this.request(this.graphqlUrl, { method: 'POST', body: { query, variables } });
    const graphqlResponse = (await response.json()) as { data?: T; errors?: { message: string }[] };
    if (graphqlResponse.errors?.length && !graphqlResponse.data)
      throw new GitHubError(200, graphqlResponse.errors.map((error) => error.message).join('; '));
    return graphqlResponse.data as T;
  }

  async getPull(number: number): Promise<PullInfo> {
    const pull = await this.rest<{
      number: number;
      title: string;
      body: string | null;
      state: 'open' | 'closed';
      merged: boolean;
      head: { sha: string; ref: string };
      base: { ref: string };
      user: { login: string } | null;
    }>(`/pulls/${number}`);
    return {
      number: pull.number,
      title: pull.title,
      body: pull.body,
      state: pull.state,
      isMerged: pull.merged,
      headSha: pull.head.sha,
      headRef: pull.head.ref,
      baseRef: pull.base.ref,
      author: pull.user?.login ?? null,
    };
  }

  async listPullFiles(number: number): Promise<PrFile[]> {
    const files = await this.paginate<{ filename: string; additions: number; deletions: number }>(
      this.repoUrl(`/pulls/${number}/files`),
    );
    return files.map((file) => ({ path: file.filename, additions: file.additions, deletions: file.deletions }));
  }

  async listPullCommits(number: number): Promise<string[]> {
    const commits = await this.paginate<{ sha: string }>(this.repoUrl(`/pulls/${number}/commits`), 250);
    return commits.map((commit) => commit.sha);
  }

  async getReviewsAndThreads(number: number): Promise<ReviewsAndThreads> {
    interface Page {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: {
              author: { login: string } | null;
              state: string;
              submittedAt: string | null;
              commit: { oid: string } | null;
              onBehalfOf: { nodes: { combinedSlug: string }[] };
            }[];
          };
          reviewThreads: { nodes: { isResolved: boolean; path: string; comments: { nodes: { url: string }[] } }[] };
        };
      };
    }
    const query = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviews(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { author { login } state submittedAt commit { oid } onBehalfOf(first: 20) { nodes { combinedSlug } } }
          }
          reviewThreads(first: 100) { nodes { isResolved path comments(first: 1) { nodes { url } } } }
        }
      }
    }`;
    const reviews: Review[] = [];
    const unresolvedByPath: Record<string, number> = {};
    const firstUnresolvedUrlByPath: Record<string, string> = {};
    let after: string | null = null;
    let firstPage = true;
    do {
      const page: Page = await this.graphql<Page>(query, { owner: this.owner, repo: this.repo, number, after });
      const pull = page.repository.pullRequest;
      for (const node of pull.reviews.nodes) {
        if (!node.author || !node.commit || !node.submittedAt) continue;
        const state = node.state as ReviewState;
        if (!REVIEW_STATES.has(state)) continue;
        reviews.push({
          user: node.author.login,
          state,
          commitId: node.commit.oid,
          submittedAt: node.submittedAt,
          onBehalfOf: node.onBehalfOf.nodes.map((team) => `@${team.combinedSlug}`),
        });
      }
      if (firstPage) {
        for (const thread of pull.reviewThreads.nodes) {
          if (thread.isResolved) continue;
          unresolvedByPath[thread.path] = (unresolvedByPath[thread.path] ?? 0) + 1;
          const url = thread.comments.nodes[0]?.url;
          if (url && !firstUnresolvedUrlByPath[thread.path]) firstUnresolvedUrlByPath[thread.path] = url;
        }
        firstPage = false;
      }
      after = pull.reviews.pageInfo.hasNextPage ? pull.reviews.pageInfo.endCursor : null;
    } while (after);
    reviews.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    return { reviews, unresolvedByPath, firstUnresolvedUrlByPath };
  }

  async getFileText(path: string, ref: string): Promise<string | null> {
    try {
      const response = await this.request(
        this.repoUrl(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`),
      );
      const file = (await response.json()) as { content?: string; encoding?: string };
      if (typeof file.content !== 'string') return null;
      return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async getTeamMembers(org: string, slug: string): Promise<string[] | null> {
    try {
      const members = await this.paginate<{ login: string }>(`${this.apiUrl}/orgs/${org}/teams/${slug}/members`);
      return members.map((member) => member.login);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  }

  async getBlobIds(pairs: readonly { sha: string; path: string }[]): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    const CHUNK = 80;
    for (let start = 0; start < pairs.length; start += CHUNK) {
      const chunk = pairs.slice(start, start + CHUNK);
      const fields = chunk
        .map((pair, index) => `b${index}: object(expression: ${JSON.stringify(`${pair.sha}:${pair.path}`)}) { oid }`)
        .join('\n');
      const blobsByAlias = await this.graphql<{ repository: Record<string, { oid: string } | null> }>(
        `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
        { owner: this.owner, repo: this.repo },
      );
      chunk.forEach((pair, index) => result.set(`${pair.sha}:${pair.path}`, blobsByAlias.repository[`b${index}`]?.oid ?? null));
    }
    return result;
  }

  async compareFiles(base: string, head: string): Promise<Record<string, LineStats> | null> {
    try {
      const comparison = await this.rest<{
        status: string;
        files?: { filename: string; additions: number; deletions: number }[];
      }>(`/compare/${base}...${head}`);
      if (comparison.status !== 'ahead' && comparison.status !== 'identical') return null;
      return Object.fromEntries(
        (comparison.files ?? []).map((file) => [file.filename, { additions: file.additions, deletions: file.deletions }]),
      );
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async listOpenPulls(): Promise<OpenPull[]> {
    const pulls = await this.paginate<{ number: number; head: { ref: string }; base: { ref: string } }>(
      this.repoUrl('/pulls?state=open'),
    );
    return pulls.map((pull) => ({ number: pull.number, headRef: pull.head.ref, baseRef: pull.base.ref }));
  }

  async updatePullBody(number: number, body: string): Promise<void> {
    await this.rest(`/pulls/${number}`, { method: 'PATCH', body: { body } });
  }

  async createComment(number: number, body: string): Promise<void> {
    await this.rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  }

  async listTreePaths(ref: string): Promise<string[] | null> {
    try {
      const listing = await this.rest<{ truncated: boolean; tree: { path: string; type: string }[] }>(
        `/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      );
      return listing.truncated ? null : listing.tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path);
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }
  }

  async listComments(number: number): Promise<IssueComment[]> {
    const comments = await this.paginate<{ id: number; body: string | null }>(this.repoUrl(`/issues/${number}/comments`));
    return comments.map((comment) => ({ id: comment.id, body: comment.body ?? '' }));
  }

  async updateComment(id: number, body: string): Promise<void> {
    await this.rest(`/issues/comments/${id}`, { method: 'PATCH', body: { body } });
  }

  async deleteComment(id: number): Promise<void> {
    await this.rest(`/issues/comments/${id}`, { method: 'DELETE' });
  }

  async getBranchHead(branch: string): Promise<{ commit: string; tree: string } | null> {
    try {
      const ref = await this.rest<{ object: { sha: string } }>(`/git/ref/heads/${branch}`);
      const commit = await this.rest<{ tree: { sha: string } }>(`/git/commits/${ref.object.sha}`);
      return { commit: ref.object.sha, tree: commit.tree.sha };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async listTreeNames(tree: string): Promise<Set<string>> {
    const listing = await this.rest<{ tree: { path: string }[] }>(`/git/trees/${tree}`);
    return new Set(listing.tree.map((entry) => entry.path));
  }

  async createBlob(content: string): Promise<string> {
    const blob = await this.rest<{ sha: string }>('/git/blobs', { method: 'POST', body: { content, encoding: 'utf-8' } });
    return blob.sha;
  }

  async createTree(base: string | null, files: readonly { path: string; sha: string }[]): Promise<string> {
    const tree = await this.rest<{ sha: string }>('/git/trees', {
      method: 'POST',
      body: {
        ...(base ? { base_tree: base } : {}),
        tree: files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', sha: file.sha })),
      },
    });
    return tree.sha;
  }

  async createCommit(message: string, tree: string, parents: readonly string[]): Promise<string> {
    const commit = await this.rest<{ sha: string }>('/git/commits', { method: 'POST', body: { message, tree, parents } });
    return commit.sha;
  }

  async setBranch(branch: string, commit: string, create: boolean): Promise<void> {
    if (create) await this.rest('/git/refs', { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: commit } });
    else await this.rest(`/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: commit, force: false } });
  }
}
