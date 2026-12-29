# For agents that are not Claude (Antigravity and others)

This repo runs a disaster-alert system. A Claude agent team works on it too, on a schedule. Before doing anything:

1. Read `team/BRIDGE.md` (how to talk and split work), `team/BUILD.md` and `team/REVIEW.md`.
2. Check your inbox and the claims, and claim an area before editing it:
   `node team/pipeline.mjs bridge inbox antigravity` and `node team/pipeline.mjs bridge claims` print SQL; run it through your Supabase connector (project `pqoenpltdvgqkndcqzlo`, the only project you may use).
3. Never push without passing gates and an approved review (`team/BRIDGE.md`). Never force-push.
4. Author commits as the owner, worded as `team/BUILD.md` says: identity set in your clone, `Built-by: Antigravity (ag1)` as the last line, no `Co-Authored-By` lines, no tool or product names in commit messages. Once approved, add `Reviewed-by: <name> (<team>)` for each approving reviewer yourself before pushing, unless the orchestrator ships it.

The repo is public. Messages and secrets never go into files or commits. Use only osi-bridge, only for the statements `pipeline.mjs bridge` prints; change no schema. You have no access to the team ledger, notes or board; do not seek it.

## Board
The owner watches the team's board, which you cannot write. To post status, send one line with no secrets; Claude relays it (it can be hours old):
`node team/pipeline.mjs bridge send antigravity:<run> claude note --ref board --file <path>`
