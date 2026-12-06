# turfwar

A GitHub Action that keeps a **code-owner review map** in each pull request's description (or a
comment, or both):

- which files each owner group has to review, and where each group stands: approved, partly
  approved (fewer approvals than required), stale (its files changed since the approval), or
  needs review;
- per file: whether it changed since the group's approval (relative to `HEAD`, e.g. `HEAD~1`),
  and how many review threads on it are unresolved;
- for a **stack** of pull requests: a grid of owner groups × pull requests showing where each
  group stands in each one; merged pull requests keep their column. An approval survives a
  restack when the owner's files are byte-identical after it;
- a `needs:<team>` label per group that still owes a review, so a search like
  `is:open label:needs:payments` is a team's queue;
- a short comment when an approval goes stale.

It is advisory: merging is still gated by CODEOWNERS and branch protection. A failure is a warning,
never a failed check.

## Use

```yaml
# .github/workflows/turfwar.yml
name: turfwar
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
  contents: read
  pull-requests: write
  issues: write
concurrency:
  group: turfwar-${{ github.event.pull_request.number || inputs.pr || 'all' }}
jobs:
  map:
    runs-on: ubuntu-latest
    steps:
      - uses: veracioux/turfwar@v0
        with:
          pr: ${{ inputs.pr }}
```

### Inputs

| input | default | |
| --- | --- | --- |
| `token` | `github.token` | Reads the pull request, writes its description, labels and comments. Reading team members needs a token that can read the organization's teams. |
| `config` | `.github/turfwar.yml` | Read from the pull request's base branch. |
| `pr` | | Numbers (comma-separated) or `all`. Empty: the event's pull request, or every open one for `workflow_dispatch` and `schedule`. |
| `dry-run` | `false` | Write the maps to the job summary only. |
| `image-branch` | | Draw the map as pictures (status pills, colours, a drawn stack grid) instead of plain Markdown, and store them on this branch of the repository. Owner groups still fold and file lines still link to their diffs. Needs `contents: write`; falls back to Markdown if the branch cannot be written. |

### Config

```yaml
# .github/turfwar.yml — every key is optional
labels: teams          # teams | all | none
label_prefix: "needs:"
notes: true            # comment when an approval goes stale
mention: true          # mention the one person who can still approve an owner group
pr_description:        # the map in the description
  enabled: true
  placement: bottom    # top | bottom
comment:               # the map in a comment of its own (both may be on)
  enabled: false
  bump: false          # repost a changed map so it stays the latest comment (notifies watchers)
teams:                 # members, for tokens that cannot read the org's teams
  "@acme/security": [sam, noor]
require:               # approvals an owner needs (default 1); pair with a ruleset's required-reviewer rule
  "@acme/security": 2
glyphs:                # emoji, or image URLs (shown 16px high)
  approved: 🟢          # every owner group approved: a pull request's column, the summary
  group_approved: ✅    # one owner group approved: the stack grid's cells, the notes
  partly_approved: 🟡
  stale: 🟠
  needs_review: ⚪
  merged: 🟣          # a merged pull request in a stack
pills:                 # status pills: an image URL, or {light, dark} URLs
  stale: { light: "https://example.com/stale-light.svg", dark: "https://example.com/stale-dark.svg" }
file_icon: "https://example.com/file.svg"   # a small image before each file name
```

The glyphs, pills and file icon default to images in this repository's `assets/glyphs`, at the
version your workflow uses. Without them (for example, a private copy of the action that readers
cannot load images from) set your own, or emoji.

### How it decides

- **Owner groups** are the owner lists of CODEOWNERS rules (read from the base branch, last
  matching rule wins). Any one owner in a group can approve its files.
- **Eligible approvals**: the reviewer is a listed user, a member of a listed team (team API, then
  `teams:` in the config), or GitHub reports the review as made on behalf of the team.
- **Stale**: a file's blob at the approved commit differs from its blob at `HEAD`. Rebases and
  restacks that leave a file alone keep the approval; an amend that touches it does not.
- **Stacks** are pull requests chained base-to-head. Merged ones are remembered in the map's
  hidden state and keep their position.
- Resolving or reopening a review thread is no workflow event: thread counts catch up on the next
  push or review, or a `workflow_dispatch` run.
- With `image-branch`, each picture is stored once, named by its content, before the map that
  shows it is written. The branch only grows; delete it to start over, at the cost of older maps'
  pictures.
- People are written `@login` in code formatting, which GitHub never turns into a mention. Only
  the one person left who can approve an owner group is mentioned (`mention: false` turns that
  off). The map is rewritten only when it changed in more than its timestamp.
- Line counts are coloured with GitHub's math rendering (`$\color{…}$`); where math is not
  rendered, such as email notifications, its source shows instead.
- In the description, the map sits between `<!-- turfwar:start -->` and `<!-- turfwar:end -->`; an
  update replaces only what is between them. A map the author moved into the middle of their text
  stays there.

## Develop

```sh
bun install
bun run test        # unit and in-memory GitHub tests
bun run typecheck
bun run build       # dist/index.mjs, committed: the action runs it
bun run e2e         # live run against a sandbox repository; see e2e/README.md
```
