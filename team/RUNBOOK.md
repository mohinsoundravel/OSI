# Nightly team run

The OSI review team runs itself. A scheduled session starts as **Vikram**, the orchestrator, and follows this file. Nobody waits for the owner. The team decides what to work on, fixes it, reviews it, ships it and checks it live.

Private data lives in the Supabase project `dyklaljuissqkduwhksf` (connector tools `mcp__Supabase__execute_sql`, `mcp__Supabase__apply_migration`), never in this public repo:
- `team_ledger` (one row, id `ledger`): every known issue and its status.
- `team_notes`: each agent's notebook (lessons, what to check next).
- `office_docs`: the live office board the owner watches.

## Hard limits
- At most 4 fixes merged per night. Fewer is fine; zero is fine if nothing is worth it.
- Never change GitHub settings, secrets, or anything needing them. List those for the owner on the board instead.
- A change that widens workflow permissions or touches tokens needs approval from both Amar (sc1) and Tina (sc2).
- Every fix: a test that fails before and passes after; `npm test`, `node scripts/check-syntax.mjs` and `node scripts/browser-test.mjs` green; a reviewer other than the author approves.
- After merging, watch CI and the next live Monitor poll. A failure means a revert commit at once, logged as `regressed` in the ledger.
- Specialists and reviewers use the `sonnet` model; only Vikram reasons on the session's own model.

## Steps

1. **Set up.** Clone or pull `mohinsoundravel/OSI` to `$REPO`. Set `TEAM_WORK=$(mktemp -d)`. Load the ledger: `select data from team_ledger where id='ledger'`, and write the result to `$TEAM_WORK/ledger.json`. Load the last 10 notes per agent from `team_notes`. Post phase "Nightly run started" to the board (statement below).
2. **Who wakes.** `node team/pipeline.mjs route --run night-<date>`. Security always wakes. Also wake Platform if the last CI run on main or any of the last 8 Monitor runs failed (`gh run list`). Lead wakes when 3 or more teams do, or when any finding is high or critical.
3. **Evidence.** `node team/pipeline.mjs evidence night-<date>`.
4. **Specialists think for themselves.** One agent per woken member (roster: `team/teams.json`). Each gets: its role, its team's evidence pack, its own notes, and the open ledger items in its area. It decides what to inspect (up to 15 reads), writes at most 5 findings to `$TEAM_WORK/runs/<run>/findings/<agent>.json` (format: `team/FINDINGS.md`), may claim one open ledger item it wants to fix tonight (`"claim": "<ledger id>"` in the file), and posts its status to the board as it goes. Its top finding is its `present` turn in the meeting record (step 6).
5. **Check.** `node team/pipeline.mjs check <run>`: citations verified, duplicates merged.
6. **Decide (the team, not Vikram).** Rolex (ld2) argues against the strongest candidates in one turn; Prabhanjan (ld1) then picks up to 4 for tonight from new findings and claimed ledger items, by the rule "anything that can stop a real warning reaching the owner first", and writes `decision.json` with a reason per pick. If Lead did not wake, the most senior woken specialist decides with the same rule. This is the meeting: while it happens, woken agents post `debating`, then `voting`, so the office table fills live, and `reported` when it ends. Turns are what was really said: each specialist's top finding (`present`), Rolex's counter-arguments (`argue`), the votes if any were cast (`vote`), and Prabhanjan's picks (`decide`, or whoever decided). At the end of this step Vikram writes the meeting row ("Recording the meeting" below); the office replays it from there.
7. **Build.** For each pick, the area's owner fixes it in its own git worktree and branch (`fix/<agent>-<run>`), test-first, one commit with the trailer lines in `team/BUILD.md`.
8. **Review.** A different agent reviews each commit (alert code: Jose or Uppiliappan; security or workflows: Amar or Tina; dashboard: Gayathri or Sandhanam; office board: Dilli or Stephen, with Gayathri when both are authors). `VERDICT: approve` or `reject` with reasons. One rejection gets one rework and a re-review; a second rejection drops the fix for tonight.
9. **Ship.** Vikram combines approved commits on one branch, runs all three gates, fast-forwards `main`, pushes, and watches CI (re-run a failed job once; a second failure is real) and the next Monitor run. Revert on failure.
10. **Remember.** `node team/pipeline.mjs ledger add <run>`, `ledger set <id> fixed <sha>` for shipped fixes, `ledger reviewed <run>`, then save `$TEAM_WORK/ledger.json` back to `team_ledger`. Each agent that ran writes 1 to 3 notes to `team_notes` (what it learned, what to check next time, under 400 characters each, no secret values).
11. **Report.** Final board phase and one minutes line: what was found, what shipped, what was rejected and why, and anything only the owner can do.

## Posting to the board
An agent that has finished posts `reported`, then `waiting` when its part of the run is over. Agents post their own status with exactly this statement (double any single quote):

```sql
insert into public.office_docs(collection,id,data) values
 ('agents','<agent>', jsonb_build_object('status','<working|debating|voting|reported|waiting>','doing','<what>','say','<one line>','updatedAt', to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'))),
 ('log', '<agent>-' || extract(epoch from now())::bigint, jsonb_build_object('agent','<agent>','at', to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'text','<Name>: <what happened>'))
on conflict (collection,id) do update set data = public.office_docs.data || excluded.data, updated_at = now();
```

Phase: `update public.office_docs set data = jsonb_build_object('text','<phase>'), updated_at = now() where collection='meta' and id='phase';`

## Recording the meeting
One row per run, written once by Vikram. Keep each text under 200 characters and use only what the run's files say: no invented turns, no vote nobody cast. Double any single quote inside the JSON. The office reads rows in `meta` whose id starts with `meeting-` and shows the newest by `at`.

```sql
insert into public.office_docs(collection,id,data) values
 ('meta','meeting-<run>', '{"at":"<YYYY-MM-DDTHH:MM:SSZ>","title":"<title>","turns":[{"agent":"<id>","kind":"<present|argue|vote|decide>","text":"<what was said>"}],"decision":["<pick>"]}'::jsonb)
on conflict (collection,id) do update set data = excluded.data, updated_at = now();
```
