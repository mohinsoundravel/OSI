# Building a fix

- Work only in your own worktree and branch (`fix/<agent>-<run>`). Never push; the orchestrator ships.
- Smallest change that fully removes the problem. Zero-dependency Node ES modules, the repo's style, comments only for why.
- Read the lessons in your brief (`node team/pipeline.mjs lessons <agent>`) before you start.
- A new test that was never seen failing proves nothing: run it on the old code and put the failure in your notes.
- Write the test first and see it fail on the old code, then fix. `npm test` and `node scripts/check-syntax.mjs` must pass.
- Update README.md or DESIGN.md only where your change makes a sentence untrue.
- One commit, authored as the owner: run `git config user.name "Mohin"` and
  `git config user.email "104252667+mohinsoundravel@users.noreply.github.com"` in your worktree first
  (never put a personal email in a commit). Short imperative subject, blank line, two or three lines on why,
  blank line, then name the agents by their team names and roles:
  `Built-by: Gayathri (Dashboard)` and, added by the orchestrator once approved, one
  `Reviewed-by: Sandhanam (Dashboard)` per approving reviewer.
  No `Co-Authored-By` lines and no model, tool or product names anywhere in commit messages (the agent name
  `Antigravity (ag1)` is allowed).
- Write notes to `$TEAM_WORK/runs/<run>/build-<agent>.md`: what changed, the test, how it failed first, what is unverified.
- Post your status to the board as you go (statement in RUNBOOK.md).
