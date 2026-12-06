/**
 * The shortest name that still tells a file apart — what a folded review thread shows for its path.
 *
 * A full path in a one-line row is mostly folders the reader already knows, and the file name it is
 * there for lands wherever the row runs out. The label keeps the end of the path, and only as much of
 * it as it takes to be unambiguous twice over:
 *
 * 1. **No other file the pull request changes ends the same way.** Two `index.ts` in one PR pull in
 *    folders until they differ, however far up that is.
 * 2. **Few files in the whole repository do** ({@link PATH_LABEL_FEW}). `index.ts`, `mod.rs` and
 *    `package.json` name nothing on their own even when the PR touches one, so a name the repository
 *    reuses widely pulls in folders until it narrows.
 *
 * The folders left out are never silent: a label carries them, and a renderer shows each by its
 * first letter ({@link fishSegment}), as fish's `prompt_pwd` does.
 */

/** The most files in the repository a label's suffix may name and still count as telling. */
export const PATH_LABEL_FEW = 3;

/**
 * How many trailing segments the repository counts go to. A suffix deeper than this is counted as
 * naming no file at all: by then the PR's own files are what still need telling apart.
 */
export const PATH_SUFFIX_DEPTH = 6;

export interface PathLabel {
  path: string;
  /** The folders left out, root first. Empty when the label is the whole path. */
  omittedFolders: string[];
  /** The segments shown, the file name last. */
  shownSegments: string[];
}

/** How many files end with a suffix; a suffix missing from the map names none. */
export type PathSuffixCounts = ReadonlyMap<string, number>;

const segmentsOf = (path: string): string[] => path.split('/').filter((segment) => segment !== '');

/**
 * How many of `files` end with each trailing-segment suffix, up to `maxDepth` segments.
 *
 * `src/index.ts` counts toward `index.ts` and `src/index.ts`, never toward `rc/index.ts`: a suffix
 * is whole segments. Duplicate paths count once.
 */
export function countPathSuffixes(
  files: Iterable<string>,
  maxDepth = Number.POSITIVE_INFINITY,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of new Set(files)) {
    const segments = segmentsOf(file);
    const deepest = Math.min(segments.length, maxDepth);
    for (let depth = 1; depth <= deepest; depth++) {
      const suffix = segments.slice(-depth).join('/');
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * A labeler over one pull request's changed files: the label of any path, in or out of that list.
 *
 * A path the list does not hold (an outdated thread's, on a file the PR no longer touches) is
 * labeled as though it were one more changed file. `repo` is null when the repository's file list
 * could not be read; the label then has only the PR's own files to tell apart.
 */
export function pathLabeler(
  changedPaths: Iterable<string>,
  repo: PathSuffixCounts | null,
  { few = PATH_LABEL_FEW }: { few?: number } = {},
): (path: string) => PathLabel {
  const known = new Set(changedPaths);
  const inPull = countPathSuffixes(known);
  return (path) => {
    const segments = segmentsOf(path);
    const extra = known.has(path) ? 0 : 1;
    for (let depth = 1; depth < segments.length; depth++) {
      const suffix = segments.slice(-depth).join('/');
      const sharedInPull = (inPull.get(suffix) ?? 0) + extra > 1;
      const commonInRepo = (repo?.get(suffix) ?? 0) > few;
      if (!sharedInPull && !commonInRepo) {
        return {
          path,
          omittedFolders: segments.slice(0, -depth),
          shownSegments: segments.slice(-depth),
        };
      }
    }
    return { path, omittedFolders: [], shownSegments: segments };
  };
}

/** {@link pathLabeler} over every path at once, keyed by path. */
export function pathLabels(
  paths: readonly string[],
  repo: PathSuffixCounts | null,
  options: { few?: number } = {},
): Map<string, PathLabel> {
  const label = pathLabeler(paths, repo, options);
  return new Map(paths.map((path) => [path, label(path)]));
}

const graphemes = (text: string): string[] => {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (part) => part.segment);
  }
  return Array.from(text);
};

/**
 * A left-out folder by its first character — two for a dot folder (`.github` → `.g`), and a whole
 * grapheme for a name that starts with one built of several code points.
 */
export function fishSegment(segment: string): string {
  if (segment.startsWith('.') && segment.length > 1) {
    return `.${graphemes(segment.slice(1))[0] ?? ''}`;
  }
  return graphemes(segment)[0] ?? '';
}

/** A {@link PathLabel} fitted to the room a row has: what is drawn, in its three greys. */
export interface FittedPathLabel {
  /** Folders drawn by their first letter ({@link fishSegment}), root first. */
  fished: string[];
  /** Folders drawn whole, root first: the label's own, and any left-out ones the room spelled out. */
  spelled: string[];
  /** The file name. */
  name: string;
  /** Whether leading folders gave way to a `…/` before the rest, to keep the file name whole. */
  elided: boolean;
  /** How many characters the label takes, `/`s, a `…/` and the `:line` included. */
  length: number;
}

/** What stands for the folders a fitted label had to drop from its front: `…/`. */
export const ELIDED_FOLDERS = '…/';

const lengthOf = (fished: readonly string[], spelled: readonly string[], file: string) =>
  fished.reduce((sum, folder) => sum + graphemes(fishSegment(folder)).length + 1, 0) +
  spelled.reduce((sum, folder) => sum + graphemes(folder).length + 1, 0) +
  graphemes(file).length;

/**
 * As much of `label`'s path as `budget` characters hold. The label is the floor: its folders are
 * always drawn whole, and the ones it leaves out start as their first letters. With room to spare,
 * left-out folders are spelled out again one at a time, the one nearest the file first — it says
 * the most about where the file is — until the next would not fit; with room for all of them, the
 * whole path. The first letters left are always the leading ones, so the path reads as one run.
 *
 * Below the label's own length the file name keeps priority: folders give way from the front —
 * first letters first, then the label's own folders, root first — behind one `…/`, until the name
 * fits. Only a name too long on its own is cut, and that is the renderer's last resort
 * ({@link cutFileName}). `line` counts toward the budget as the `:line` after the name.
 */
export function fitPathLabel(
  label: PathLabel,
  line: number | null,
  budget: number,
): FittedPathLabel {
  const name = label.shownSegments[label.shownSegments.length - 1] ?? label.path;
  const file = `${name}${line != null ? `:${line}` : ''}`;
  const spelled = label.shownSegments.slice(0, -1);
  let fished = label.omittedFolders;
  let length = lengthOf(fished, spelled, file);
  while (fished.length > 0) {
    const nearest = fished[fished.length - 1] ?? '';
    const grown = length - graphemes(fishSegment(nearest)).length + graphemes(nearest).length;
    if (grown > budget) break;
    fished = fished.slice(0, -1);
    spelled.unshift(nearest);
    length = grown;
  }
  if (length <= budget) return { fished, spelled, name, elided: false, length };
  // Too long even as the label: drop folders from the front, behind one `…/`, to keep the name.
  const prefix = graphemes(ELIDED_FOLDERS).length;
  let kept = { fished: [...fished], spelled: [...spelled] };
  let keptLength = prefix + lengthOf(kept.fished, kept.spelled, file);
  while (keptLength > budget && (kept.fished.length > 0 || kept.spelled.length > 0)) {
    kept =
      kept.fished.length > 0
        ? { fished: kept.fished.slice(1), spelled: kept.spelled }
        : { fished: kept.fished, spelled: kept.spelled.slice(1) };
    keptLength = prefix + lengthOf(kept.fished, kept.spelled, file);
  }
  return { ...kept, name, elided: true, length: keptLength };
}

/**
 * `text` cut in its middle to at most `chars` characters, keeping `tail` (the extension and the
 * `:line`) whole: `NotificationPreferencesPanel.tsx:88` → `Notificat….tsx:88`.
 *
 * Characters are graphemes, so a cut never splits one. The head keeps at least one; a room too small
 * for that still gets the head's first character, the ellipsis and the tail.
 */
export function cutFileName(text: string, tail: string, chars: number): string {
  const all = graphemes(text);
  if (all.length <= chars) return text;
  const tailLength = text.endsWith(tail) ? graphemes(tail).length : 0;
  const head = Math.max(1, chars - tailLength - 1);
  const kept = all.slice(0, Math.min(head, all.length - tailLength));
  return `${kept.join('')}…${tailLength ? tail : ''}`;
}

/**
 * The extension and line a cut keeps: `.tsx:88` of `Panel.tsx:88`, `:12` of `Makefile:12`. A leading
 * dot is a hidden file's name, not its extension.
 */
export function fileNameTail(name: string, line: number | null): string {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot) : '';
  return `${extension}${line != null ? `:${line}` : ''}`;
}

/** The counts a label needs from {@link countPathSuffixes}: those over the threshold. */
export function commonPathSuffixes(
  counts: ReadonlyMap<string, number>,
  few = PATH_LABEL_FEW,
): Record<string, number> {
  const common: Record<string, number> = {};
  for (const [suffix, count] of counts) if (count > few) common[suffix] = count;
  return common;
}
