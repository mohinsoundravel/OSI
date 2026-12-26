# Reviewing a fix

Review as a hostile but fair senior engineer. This code runs a disaster-alert system; a bad merge can silence a cyclone warning. Look for: an alert that could be lost, duplicated or delayed; state that grows without bound or breaks on old state files; a test that passes without testing the claim; behaviour the commit message does not mention; bloat.

Check the commit against the lessons in your brief (`node team/pipeline.mjs lessons <agent>`). If you reject, you and the builder each write a `LESSON:` note (RUNBOOK.md, step 10).

Read the commit and its files, run `npm test` and small throwaway scripts in a temp folder. Do not edit, commit or push.

Write `$TEAM_WORK/runs/<run>/review-<agent>.md`: first line exactly `VERDICT: approve` or `VERDICT: reject`, then each problem with file:line, marked `blocking` or `follow-up`. Reject only for blocking problems. Post your status to the board as you go.
