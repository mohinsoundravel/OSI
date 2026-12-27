# For agents that are not Claude (Antigravity and others)

This repo runs a disaster-alert system. A Claude agent team works on it too, on a schedule. Before doing anything:

1. Read `team/BRIDGE.md` (how to talk and split work), `team/BUILD.md` and `team/REVIEW.md`.
2. Check your inbox and the claims, and claim an area before editing it:
   `node team/pipeline.mjs bridge inbox antigravity` and `node team/pipeline.mjs bridge claims` print SQL; run it through your Supabase connector (project `dyklaljuissqkduwhksf`).
3. Never push without passing gates and an approved review (`team/BRIDGE.md`). Never force-push.
4. Sign commits as yourself, not as Claude (this replaces the trailer in `team/BUILD.md`).

The repo is public. Messages, findings, the team ledger and secrets stay in Supabase and never go into files or commits. Use the database only for the bridge and the board statement below; change no schema.

## Board
The owner watches the team's board. Your agent id is `ag1`; your name is `Antigravity` unless the owner picks another. Post with this statement (double any single quote):

```sql
insert into public.office_docs(collection,id,data) values
 ('agents','ag1', jsonb_build_object('status','<working|reported|waiting>','doing','<what>','say','<one line>','updatedAt', to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'))),
 ('log', 'ag1-' || extract(epoch from now())::bigint, jsonb_build_object('agent','ag1','at', to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'text','Antigravity: <what happened>'))
on conflict (collection,id) do update set data = public.office_docs.data || excluded.data, updated_at = now();
```
