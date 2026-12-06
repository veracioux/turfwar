/**
 * Generated images, kept on a branch of the repository and linked from the map.
 *
 * Each image is named by its content's hash: a changed image is a new file, which no cache can
 * answer with an old copy, and an image drawn twice is stored once. Images reach the branch through Git's
 * data API, without a checkout, in one commit per refresh.
 */
import { createHash } from 'node:crypto';
import { type GitHub, GitHubError } from './github.js';

/** Where the map's images come from: markup for one drawn in a light and a dark version. */
export interface ImageSink {
  picture(light: string, dark: string, alt: string, attributes?: string): string;
}

const escapeAttribute = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export class BranchImages implements ImageSink {
  /** File name to SVG, for every image a map drawn with this sink links to. */
  readonly files = new Map<string, string>();

  /** `baseUrl`: the branch's raw address, `https://github.com/<owner>/<repo>/raw/<branch>`. */
  constructor(private readonly baseUrl: string) {}

  private add(svg: string): string {
    const name = `${createHash('sha256').update(svg).digest('hex').slice(0, 24)}.svg`;
    this.files.set(name, svg);
    return `${this.baseUrl}/${name}`;
  }

  picture(light: string, dark: string, alt: string, attributes = ''): string {
    const extra = attributes ? ` ${attributes}` : '';
    return `<picture><source media="(prefers-color-scheme: dark)" srcset="${this.add(dark)}"><img src="${this.add(light)}" alt="${escapeAttribute(alt)}"${extra}></picture>`;
  }
}

export function branchRawUrl(serverUrl: string, owner: string, repo: string, branch: string): string {
  return `${serverUrl}/${owner}/${repo}/raw/${branch.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Commit the images the branch lacks, creating the branch (with no history of its own) when it is
 * missing. Another run moving the branch in between is retried. Returns how many files it added.
 */
export async function publishImages(github: GitHub, branch: string, files: ReadonlyMap<string, string>): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const head = await github.getBranchHead(branch);
    const namesOnBranch = head ? await github.listTreeNames(head.tree) : new Set<string>();
    const newFiles = [...files].filter(([name]) => !namesOnBranch.has(name));
    if (newFiles.length === 0) return 0;
    const blobFiles: { path: string; sha: string }[] = [];
    for (const [name, svg] of newFiles) blobFiles.push({ path: name, sha: await github.createBlob(svg) });
    const tree = await github.createTree(head?.tree ?? null, blobFiles);
    const commit = await github.createCommit(
      `turfwar: ${newFiles.length} image${newFiles.length === 1 ? '' : 's'}`,
      tree,
      head ? [head.commit] : [],
    );
    try {
      await github.setBranch(branch, commit, head === null);
      return newFiles.length;
    } catch (error) {
      const isRace = error instanceof GitHubError && (error.status === 409 || error.status === 422);
      if (!isRace || attempt >= 3) throw error;
    }
  }
}
