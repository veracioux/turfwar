# Live end-to-end run

`bun run e2e` drives a private sandbox repository (`<user>/turfwar-sandbox`, created when missing)
through the stack scenario and checks the maps and notes turfwar writes:

1. a stack of three opens: every map lists it, every owner group needs review;
2. an approval: the group turns green, so does the team the user is in, and no comment is posted;
3. a second pull request approved;
4. the bottom one amended and the rest restacked: the amended file goes stale and gets one
   comment, approvals on untouched files carry over;
5. a refresh with nothing new writes nothing;
6. approval again: every group approved;
7. the bottom one merges, GitHub retargets the next: it stays in the grid as merged.

```sh
TURFWAR_E2E_TOKEN=$(gh auth token --user <user>) TURFWAR_E2E_USER=<user> bun run e2e
```

Optional:

- `TURFWAR_E2E_IMAGE_BRANCH=turfwar-images`: draw the maps as pictures on that branch.
- `TURFWAR_E2E_PLACEMENT=comment`: put the map in a comment instead of the description, and check
  the description stays untouched and the one map comment is edited in place.

The token needs the `repo` and `workflow` scopes. Every call and push is made with it: git runs
with the global config disabled, so no SSH rewrite or other identity can stand in. The run
refuses to start when the token belongs to another user. Pull requests are opened by
`github-actions[bot]` through a helper workflow, since an author cannot approve their own.
