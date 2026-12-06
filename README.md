# turfwar

A GitHub Action that shows, on every pull request, which code owners still have to review what,
and whose approval a later push made stale.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/map-dark.png">
  <img alt="A code-owner review map: a stack grid of owner groups by pull request, then each owner group of this pull request with its status, files, line counts, changes since its approval and unresolved threads." src="docs/map-light.png">
</picture>

<details>
<summary>The same map without <code>image-branch</code>: plain Markdown</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/map-markdown-dark.png">
  <img alt="The same map in plain Markdown: a table for the stack grid, one row per owner group with its files folded underneath." src="docs/map-markdown-light.png">
</picture>
</details>

## What it shows

- **Each owner group** from CODEOWNERS, its files, and its status: approved, stale or needs review.
- **Per file:** what changed since the approval (linked to that diff) and unresolved threads.
- **A stack** of pull requests: owner groups × pull requests. Merged ones keep their column.
- **Who to wait on:** when one person is left who can approve, they are @mentioned. Everyone else is
  written `@login` in code, which notifies nobody.
- **A comment when an approval goes stale.** GitHub's timeline already shows the rest.

Advisory only: CODEOWNERS and branch protection still decide merging. A failure is a warning,
never a failed check.

## Setup

```yaml
# .github/workflows/turfwar.yml
name: turfwar
on:
  pull_request:
    types: [opened, reopened, synchronize, edited]
  pull_request_review:
    types: [submitted, dismissed]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request numbers, or "all"
        default: all
permissions:
  contents: read
  pull-requests: write
jobs:
  map:
    # An edit matters only when it moves the pull request to a new base (the one below it merged).
    if: github.event.action != 'edited' || github.event.changes.base
    concurrency:
      group: turfwar-${{ github.event.pull_request.number || inputs.pr || 'all' }}
    runs-on: ubuntu-latest
    steps:
      - uses: veracioux/turfwar@v0
        with:
          pr: ${{ inputs.pr }}
```

For the drawn map in the first screenshot, add `image-branch: turfwar-images` and
`contents: write`.

### Inputs

| input | default | |
| --- | --- | --- |
| `token` | `github.token` | Reads the pull request, writes the map and comments. To name team members it must read the organization's teams: see [Team members](#team-members). |
| `config` | `.github/turfwar.yml` | Read from the pull request's base branch. |
| `pr` | | Pull request numbers (comma-separated) or `all`. Empty: the event's pull request; every open one for `workflow_dispatch` and `schedule`. |
| `dry-run` | `false` | Write the maps to the job summary only. |
| `image-branch` | | Draw the map as pictures and store them on this branch. Needs `contents: write`. Falls back to Markdown if the branch can't be written. |

### Config

```yaml
# .github/turfwar.yml: every key is optional
notes: true                 # comment when an approval goes stale
mention_lone_members: true  # @mention the one person left who can approve
pr_description:
  enabled: true
  placement: bottom         # top | bottom
comment:                    # the map in a comment of its own; may be on with pr_description
  enabled: false
  bump: false               # repost a changed map so it stays the latest comment (notifies watchers)
teams:                      # team members, if the token can't read them
  "@acme/security": [sam, noor]
```

### Team members

CODEOWNERS names teams, not people. Without the members, turfwar can't name who can review,
mention the one left, or count an approval from a member the team wasn't asked through. The default
`GITHUB_TOKEN` can't read an organization's teams.

- **Recommended:** a GitHub App with *Organization → Members: read* and *Repository → Pull requests:
  write, Contents: read* (*write* with `image-branch`):

  ```yaml
      steps:
        - uses: actions/create-github-app-token@v3
          id: app
          with:
            client-id: ${{ vars.TURFWAR_APP_CLIENT_ID }}
            private-key: ${{ secrets.TURFWAR_APP_PRIVATE_KEY }}
        - uses: veracioux/turfwar@v0
          with:
            token: ${{ steps.app.outputs.token }}
  ```

  The app's bot then writes the map instead of `github-actions[bot]`.
- **Fallback:** list members under `teams:`. Works with the default token; you keep it current. When
  the token can read a team, the organization wins.

## How it decides

- **Owner group:** the owners of one CODEOWNERS rule (base branch, last match wins). One approval
  from any of them covers its files.
- **Approval counts** when the reviewer is a listed user, a team member, or GitHub records the review
  as made for the team.
- **Stale:** a file differs from what was approved (compared by content). Rebases and restacks that
  leave a file alone keep the approval.
- **Stack:** pull requests chained base-to-head. The map remembers merged ones.
- **Refresh:** on every push and review. Resolving a thread triggers no workflow, so thread counts
  catch up on the next push, review or `workflow_dispatch`.
- **Description:** the map sits between `<!-- turfwar:start -->` and `<!-- turfwar:end -->`; only
  that part is rewritten, and only when the map changed.
- **`image-branch`:** each picture is stored once, named by its content. The branch only grows;
  deleting it removes older maps' pictures.
- **Line counts** are coloured with GitHub's math (`$\color{…}$`). Email notifications show the
  source.

## Develop

```sh
bun install
bun run test        # unit and in-memory GitHub tests
bun run typecheck
bun run build       # dist/index.mjs, committed: the action runs it
bun run e2e         # live run against a sandbox repository; see e2e/README.md
```
