import { describe, expect, it } from 'bun:test';
import {
  PATH_LABEL_FEW,
  commonPathSuffixes,
  countPathSuffixes,
  cutFileName,
  fileNameTail,
  fitPathLabel,
  fishSegment,
  pathLabeler,
  pathLabels,
} from '../src/pathLabel.js';

/** The label as it reads: left-out folders, then what is shown. */
const read = (label: { omittedFolders: string[]; shownSegments: string[] }) => ({
  omitted: label.omittedFolders.join('/'),
  shown: label.shownSegments.join('/'),
});

/** A repository where these suffixes end this many files, the way the server sends them. */
const repoOf = (counts: Record<string, number>) => new Map(Object.entries(counts));

interface LabelCase {
  name: string;
  pull: string[];
  repo: Record<string, number>;
  path: string;
  want: { omitted: string; shown: string };
}

describe('pathLabels', () => {
  it.each<LabelCase>([
    {
      name: 'a distinctive file name stands alone',
      pull: ['apps/api/src/modules/search/fuzzy-matcher.service.ts', 'README.md'],
      repo: {},
      path: 'apps/api/src/modules/search/fuzzy-matcher.service.ts',
      want: { omitted: 'apps/api/src/modules/search', shown: 'fuzzy-matcher.service.ts' },
    },
    {
      name: 'the same name twice in the PR takes one folder to differ',
      pull: ['apps/api/search/index.ts', 'apps/web/search/SearchBox.tsx', 'apps/web/feed/index.ts'],
      repo: {},
      path: 'apps/api/search/index.ts',
      want: { omitted: 'apps/api', shown: 'search/index.ts' },
    },
    {
      name: 'the same name twice in the PR takes folders until they differ, several levels up',
      pull: ['apps/api/src/modules/search/index.ts', 'apps/web/src/modules/search/index.ts'],
      repo: {},
      path: 'apps/web/src/modules/search/index.ts',
      want: { omitted: 'apps', shown: 'web/src/modules/search/index.ts' },
    },
    {
      name: 'common in the repo but alone in the PR still takes a folder',
      pull: ['apps/api/src/modules/search/index.ts', 'docs/setup.md'],
      repo: { 'index.ts': 148 },
      path: 'apps/api/src/modules/search/index.ts',
      want: { omitted: 'apps/api/src/modules', shown: 'search/index.ts' },
    },
    {
      name: 'a common folder too keeps climbing (src/index.ts)',
      pull: ['apps/api/src/index.ts'],
      repo: { 'index.ts': 148, 'src/index.ts': 14 },
      path: 'apps/api/src/index.ts',
      want: { omitted: 'apps', shown: 'api/src/index.ts' },
    },
    {
      name: 'a root file is its own whole path',
      pull: ['package.json', 'apps/api/package.json'],
      repo: { 'package.json': 15 },
      path: 'package.json',
      want: { omitted: '', shown: 'package.json' },
    },
    {
      name: 'a path that is the tail of another: the longer one adds its folder',
      pull: ['index.ts', 'src/index.ts'],
      repo: {},
      path: 'src/index.ts',
      want: { omitted: '', shown: 'src/index.ts' },
    },
    {
      name: 'a path that is the tail of another: the shorter one is the whole path',
      pull: ['index.ts', 'src/index.ts'],
      repo: {},
      path: 'index.ts',
      want: { omitted: '', shown: 'index.ts' },
    },
    {
      name: 'a suffix is whole segments: rc/index.ts does not collide with src/index.ts',
      pull: ['a/src/index.ts', 'b/rc/index.ts'],
      repo: {},
      path: 'a/src/index.ts',
      want: { omitted: 'a', shown: 'src/index.ts' },
    },
    {
      name: 'a duplicated path is one file',
      pull: ['lib/pricing.ts', 'lib/pricing.ts'],
      repo: {},
      path: 'lib/pricing.ts',
      want: { omitted: 'lib', shown: 'pricing.ts' },
    },
    {
      name: 'case matters: Index.ts and index.ts are two names',
      pull: ['a/Index.ts', 'b/index.ts'],
      repo: {},
      path: 'b/index.ts',
      want: { omitted: 'b', shown: 'index.ts' },
    },
    {
      name: `${PATH_LABEL_FEW} files in the repo is few enough to stop`,
      pull: ['apps/api/utils.ts'],
      repo: { 'utils.ts': PATH_LABEL_FEW },
      path: 'apps/api/utils.ts',
      want: { omitted: 'apps/api', shown: 'utils.ts' },
    },
    {
      name: `${PATH_LABEL_FEW + 1} files in the repo is not`,
      pull: ['apps/api/utils.ts'],
      repo: { 'utils.ts': PATH_LABEL_FEW + 1 },
      path: 'apps/api/utils.ts',
      want: { omitted: 'apps', shown: 'api/utils.ts' },
    },
    {
      name: 'dot folders are segments like any other',
      pull: ['.github/workflows/ci.yml', 'deploy/workflows/ci.yml'],
      repo: {},
      path: '.github/workflows/ci.yml',
      want: { omitted: '', shown: '.github/workflows/ci.yml' },
    },
    {
      name: 'multi-byte names compare as written',
      pull: ['docs/日本語/説明.md', 'docs/中文/説明.md'],
      repo: {},
      path: 'docs/日本語/説明.md',
      want: { omitted: 'docs', shown: '日本語/説明.md' },
    },
  ])('$name', ({ pull, repo, path, want }) => {
    const label = pathLabels(pull, repoOf(repo)).get(path);
    if (!label) throw new Error(`no label for ${path}`);
    expect(read(label)).toEqual(want);
  });

  it('with no repo list, only the PR’s own files are told apart', () => {
    const label = pathLabeler(['apps/api/src/index.ts', 'apps/api/src/server.ts'], null);
    expect(read(label('apps/api/src/index.ts'))).toEqual({
      omitted: 'apps/api/src',
      shown: 'index.ts',
    });
  });

  it('labels a path the PR no longer changes as one more of its files', () => {
    const label = pathLabeler(['apps/web/search/index.ts'], null);
    expect(read(label('apps/api/search/index.ts'))).toEqual({
      omitted: 'apps',
      shown: 'api/search/index.ts',
    });
    expect(read(label('apps/api/search/other.ts'))).toEqual({
      omitted: 'apps/api/search',
      shown: 'other.ts',
    });
  });

  it('honours a different threshold', () => {
    const label = pathLabeler(['a/b/index.ts'], repoOf({ 'index.ts': 2 }), { few: 1 });
    expect(read(label('a/b/index.ts'))).toEqual({ omitted: 'a', shown: 'b/index.ts' });
  });
});

describe('countPathSuffixes', () => {
  it('counts every trailing suffix of whole segments, each path once', () => {
    expect(
      Object.fromEntries(
        countPathSuffixes(['src/index.ts', 'lib/src/index.ts', 'src/index.ts', 'index.ts']),
      ),
    ).toEqual({
      'index.ts': 3,
      'src/index.ts': 2,
      'lib/src/index.ts': 1,
    });
  });

  it('stops at the depth it is given', () => {
    expect([...countPathSuffixes(['a/b/c/d.ts'], 2).keys()]).toEqual(['d.ts', 'c/d.ts']);
  });

  it('keeps only what more than a few files share, for the wire', () => {
    const counts = countPathSuffixes(['a/x.ts', 'b/x.ts', 'c/x.ts', 'd/x.ts', 'e/y.ts']);
    expect(commonPathSuffixes(counts)).toEqual({ 'x.ts': 4 });
  });
});

describe('fishSegment', () => {
  it.each([
    ['apps', 'a'],
    ['.github', '.g'],
    ['.', '.'],
    ['日本語', '日'],
    ['👩‍💻tools', '👩‍💻'],
    ['', ''],
  ])('%s → %s', (segment, want) => {
    expect(fishSegment(segment)).toBe(want);
  });
});

describe('cutFileName', () => {
  it.each([
    ['fits', 'pricing.ts:84', '.ts:84', 20, 'pricing.ts:84'],
    ['exactly fits', 'pricing.ts:84', '.ts:84', 13, 'pricing.ts:84'],
    [
      'cut in the middle',
      'NotificationPreferencesPanel.tsx:88',
      '.tsx:88',
      17,
      'Notificat….tsx:88',
    ],
    ['no room left: one head character', 'longname.sql:5', '.sql:5', 3, 'l….sql:5'],
    ['multi-byte, whole characters', '日本語の説明書.md:3', '.md:3', 8, '日本….md:3'],
    ['a tail it does not end with is not kept', 'Makefile:12', '.mk', 6, 'Makef…'],
  ])('%s', (_, text, tail, chars, want) => {
    expect(cutFileName(text, tail, chars)).toBe(want);
  });
});

describe('fileNameTail', () => {
  it.each([
    ['Panel.tsx', 88, '.tsx:88'],
    ['Makefile', 12, ':12'],
    ['.env', 3, ':3'],
    ['archive.tar.gz', null, '.gz'],
  ])('%s:%s → %s', (name, line, want) => {
    expect(fileNameTail(name, line)).toBe(want);
  });
});

describe('fitPathLabel', () => {
  const label = {
    path: 'apps/web/src/components/shared/use-parse.ts',
    omittedFolders: ['apps', 'web', 'src', 'components'],
    shownSegments: ['shared', 'use-parse.ts'],
  };
  // a/w/s/c/shared/use-parse.ts:35 is 30 characters; the whole path with its line is 46.
  const draw = (
    { fished, spelled, name, elided }: ReturnType<typeof fitPathLabel>,
    line: number | null,
  ) =>
    (elided ? '…/' : '') +
    [...fished.map((f) => f[0]), ...spelled, `${name}${line != null ? `:${line}` : ''}`].join('/');

  it.each([
    ['the name too long even alone: every folder gives way', 10, '…/use-parse.ts:35', 17],
    [
      'short of the label: the leading letters give way first',
      28,
      '…/s/c/shared/use-parse.ts:35',
      28,
    ],
    ['shorter: the label’s own folder goes last', 20, '…/use-parse.ts:35', 17],
    ['exactly the label', 30, 'a/w/s/c/shared/use-parse.ts:35', 30],
    ['one short of the nearest folder', 38, 'a/w/s/c/shared/use-parse.ts:35', 30],
    ['the nearest folder, spelled', 39, 'a/w/s/components/shared/use-parse.ts:35', 39],
    ['two folders', 41, 'a/w/src/components/shared/use-parse.ts:35', 41],
    ['one short of the whole path', 45, 'a/web/src/components/shared/use-parse.ts:35', 43],
    ['the whole path', 46, 'apps/web/src/components/shared/use-parse.ts:35', 46],
    ['more than enough', 200, 'apps/web/src/components/shared/use-parse.ts:35', 46],
  ])('%s (budget %i)', (_, budget, want, length) => {
    const fitted = fitPathLabel(label, 35, budget);
    expect(draw(fitted, 35)).toBe(want);
    expect(fitted.length).toBe(length);
    expect(fitted.length).toBe(want.length);
  });

  it('stops at the first folder that does not fit, leaving the leading ones as letters', () => {
    // `x/very-long-folder-name/b/c.ts`: spelling `b` fits, the long one next does not, and `x`
    // behind it stays a letter even though it alone would fit — the letters stay one leading run.
    const fitted = fitPathLabel(
      {
        path: 'x/very-long-folder-name/b/c.ts',
        omittedFolders: ['x', 'very-long-folder-name', 'b'],
        shownSegments: ['c.ts'],
      },
      null,
      12,
    );
    expect(fitted).toEqual({
      fished: ['x', 'very-long-folder-name'],
      spelled: ['b'],
      name: 'c.ts',
      elided: false,
      length: 10,
    });
  });

  it('counts a dot folder by its two-character letter, and no line when there is none', () => {
    const fitted = fitPathLabel(
      {
        path: '.github/workflows/ci.yml',
        omittedFolders: ['.github', 'workflows'],
        shownSegments: ['ci.yml'],
      },
      null,
      0,
    );
    // No room at all: the folders give way to `…/`, and the name is left for the renderer to cut.
    expect(fitted).toEqual({ fished: [], spelled: [], name: 'ci.yml', elided: true, length: 8 });
    expect(
      fitPathLabel(
        {
          path: '.github/workflows/ci.yml',
          omittedFolders: ['.github', 'workflows'],
          shownSegments: ['ci.yml'],
        },
        null,
        11,
      ),
    ).toEqual({
      fished: ['.github', 'workflows'],
      spelled: [],
      name: 'ci.yml',
      elided: false,
      length: 11,
    });
  });

  it('leaves a label that is already the whole path alone', () => {
    const fitted = fitPathLabel(
      { path: 'README.md', omittedFolders: [], shownSegments: ['README.md'] },
      3,
      100,
    );
    expect(fitted).toEqual({
      fished: [],
      spelled: [],
      name: 'README.md',
      elided: false,
      length: 11,
    });
  });

  it('does not change the label it was given', () => {
    const shown = ['shared', 'use-parse.ts'];
    fitPathLabel({ ...label, shownSegments: shown }, 35, 200);
    expect(shown).toEqual(['shared', 'use-parse.ts']);
  });
});
