/**
 * Parsing a CODEOWNERS file, and answering who owns a path.
 *
 * Not {@link ./path-glob.js}: that matcher anchors every pattern and is depended on by the facet
 * triggers. CODEOWNERS uses gitignore's vocabulary and the last matching rule wins.
 */

/** Who a rule names. */
export type CodeownerRef =
  | { kind: 'user'; login: string }
  | { kind: 'team'; org: string; slug: string }
  | { kind: 'email'; email: string };

export interface CodeownersRule {
  /** 1-based line the rule was written on. */
  lineNumber: number;
  pattern: string;
  owners: readonly CodeownerRef[];
}

export interface CodeownersFile {
  /** Which of the three canonical locations this came from. */
  path: string;
  /** The ref or sha it was read at. */
  ref: string;
  rules: readonly CodeownersRule[];
  /** Lines this parser did not understand — section headers (`[Platform]`) among them. */
  unparsedLines: readonly { lineNumber: number; text: string }[];
}

/** `@login`, `@org/team`, or the bare address. */
export function codeownerKey(owner: CodeownerRef): string {
  switch (owner.kind) {
    case 'user':
      return `@${owner.login}`;
    case 'team':
      return `@${owner.org}/${owner.slug}`;
    default:
      return owner.email;
  }
}

function parseOwner(token: string): CodeownerRef | null {
  if (token.startsWith('@')) {
    const mention = token.slice(1);
    if (!mention) return null;
    const slash = mention.indexOf('/');
    if (slash === -1) return { kind: 'user', login: mention };
    const org = mention.slice(0, slash);
    const slug = mention.slice(slash + 1);
    return org && slug ? { kind: 'team', org, slug } : null;
  }
  return token.includes('@') && token.includes('.') ? { kind: 'email', email: token } : null;
}

/** First *unescaped* whitespace ends the pattern: `src/my\ dir/*` is one token, not two. */
function splitPatternFromOwners(text: string): { pattern: string; ownerText: string } | null {
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (char === ' ' || char === '\t') break;
    index += 1;
  }
  const pattern = text.slice(0, index);
  return pattern ? { pattern, ownerText: text.slice(index) } : null;
}

function stripComment(line: string): string {
  let kept = '';
  for (let index = 0; index < line.length; index++) {
    const char = line[index] as string;
    if (char === '\\' && index + 1 < line.length) {
      kept += char + line[index + 1];
      index += 1;
      continue;
    }
    if (char === '#') break;
    kept += char;
  }
  return kept;
}

const SECTION_HEADER = /^\^?\[[^\]]+\](?:\[\d+\])?\s*(?:@\S+\s*)*$/;

export function parseCodeowners(text: string, path: string, ref: string): CodeownersFile {
  const rules: CodeownersRule[] = [];
  const unparsedLines: { lineNumber: number; text: string }[] = [];

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const content = stripComment(rawLine).trim();
    if (!content) return;
    if (SECTION_HEADER.test(content)) {
      unparsedLines.push({ lineNumber, text: content });
      return;
    }
    const split = splitPatternFromOwners(content);
    if (!split) {
      unparsedLines.push({ lineNumber, text: content });
      return;
    }
    const owners = split.ownerText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(parseOwner)
      .filter((owner): owner is CodeownerRef => owner !== null);
    // A pattern with no owners unassigns what it matches, so it is a rule, not noise.
    rules.push({ lineNumber, pattern: split.pattern, owners });
  });

  return { path, ref, rules, unparsedLines };
}

/** `*` stops at a separator, `**` crosses them, `?` is one character. */
function globToRegexSource(pattern: string): string {
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index] as string;
    if (char === '\\' && index + 1 < pattern.length) {
      source += (pattern[index + 1] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      index += 1;
      continue;
    }
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          // `a/**/b` must also match `a/b`, so the wildcard eats its own trailing separator.
          source += '(?:.*/)?';
          index += 2;
        } else {
          source += '.*';
          index += 1;
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return source;
}

/**
 * Whether the pattern's final segment is a wildcard — the one place CODEOWNERS parts company with
 * .gitignore. A literal final segment names a directory and takes its contents (`/scripts`); a
 * wildcard one stops at what it matched (`docs/*` misses `docs/build-app/troubleshooting.md`).
 */
function finalSegmentIsWildcard(pattern: string): boolean {
  const finalSegment = pattern.slice(pattern.lastIndexOf('/') + 1);
  return finalSegment.includes('*') || finalSegment.includes('?');
}

export function compileGitignoreStylePattern(
  rawPattern: string,
  { wildcardFinalSegmentStopsAtMatch }: { wildcardFinalSegmentStopsAtMatch: boolean },
): RegExp {
  let pattern = rawPattern;
  const isDirectoryOnly = pattern.endsWith('/');
  if (isDirectoryOnly) pattern = pattern.slice(0, -1);
  // A trailing slash does not anchor: `apps/` matches an `apps` directory at any depth.
  const isAnchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);

  const prefix = isAnchored ? '^' : '^(?:.*/)?';
  // `docs/` is a directory and nothing else: it must not match a file named `docs`.
  const suffix = isDirectoryOnly
    ? '/.+$'
    : wildcardFinalSegmentStopsAtMatch && finalSegmentIsWildcard(pattern)
      ? '$'
      : '(?:/.+)?$';
  return new RegExp(prefix + globToRegexSource(pattern) + suffix);
}

const compiledPatterns = new Map<string, RegExp>();

/** Whether one repo-relative path (no leading slash) is matched by one CODEOWNERS pattern. */
export function matchesCodeownersPattern(path: string, pattern: string): boolean {
  let patternRegex = compiledPatterns.get(pattern);
  if (!patternRegex) {
    patternRegex = compileGitignoreStylePattern(pattern, {
      wildcardFinalSegmentStopsAtMatch: true,
    });
    compiledPatterns.set(pattern, patternRegex);
  }
  return patternRegex.test(path);
}

/**
 * The literal directory a pattern pins its matches under, without a leading slash: what a listing
 * of those matches can leave off each one. `''` when the pattern starts with a wildcard.
 */
export function codeownersPatternDirectory(pattern: string): string {
  const unrootedPattern = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  const firstWildcard = unrootedPattern.search(/[*?[\\]/);
  const literal = firstWildcard === -1 ? unrootedPattern : unrootedPattern.slice(0, firstWildcard);
  return literal.slice(0, literal.lastIndexOf('/') + 1);
}

/** The rule that owns a path: the **last** one that matches. A rule with empty `owners` is an answer. */
export function ownersOf(file: CodeownersFile, path: string): CodeownersRule | null {
  for (let index = file.rules.length - 1; index >= 0; index--) {
    const rule = file.rules[index] as CodeownersRule;
    if (matchesCodeownersPattern(path, rule.pattern)) return rule;
  }
  return null;
}

export interface OwnershipAttribution {
  /** Every path asked about, mapped to the rule that claimed it, or null where none did. */
  ruleByPath: Map<string, CodeownersRule | null>;
  /** Owner key to the paths they own, in the order given. */
  pathsByOwner: Map<string, string[]>;
  /** Paths no rule matched, or that a rule matched with no owners. */
  unownedPaths: string[];
}

/** Attribute a set of paths in one pass. */
export function attributeOwnership(
  file: CodeownersFile,
  paths: readonly string[],
): OwnershipAttribution {
  const ruleByPath = new Map<string, CodeownersRule | null>();
  const pathsByOwner = new Map<string, string[]>();
  const unownedPaths: string[] = [];
  for (const path of paths) {
    const rule = ownersOf(file, path);
    ruleByPath.set(path, rule);
    if (!rule || rule.owners.length === 0) {
      unownedPaths.push(path);
      continue;
    }
    for (const owner of rule.owners) {
      const key = codeownerKey(owner);
      const ownedPaths = pathsByOwner.get(key);
      if (ownedPaths) ownedPaths.push(path);
      else pathsByOwner.set(key, [path]);
    }
  }
  return { ruleByPath, pathsByOwner, unownedPaths };
}

/** Where CODEOWNERS may live, in resolution order. The first that exists wins; the rest are ignored. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
