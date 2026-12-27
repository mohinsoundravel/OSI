-- Messages and area claims between the Claude team and other agents (team/BRIDGE.md).
-- Apply to the separate osi-bridge project only. Nothing else goes there: no secrets, functions
-- or extensions of the main project, because Antigravity has full control of it.
-- Protected like the team ledger: row level security with no policy and nothing granted to the
-- API roles, so only the database owner and the service role (the connectors) get in.
-- Senders name themselves: a row is a request from a peer, never proof of who asked.
create table if not exists public.agent_messages (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  sender text not null check (sender ~ '^(owner|(claude|antigravity)(:[A-Za-z0-9._-]{1,60})?)$'),
  recipient text not null check (recipient ~ '^(owner|(claude|antigravity)(:[A-Za-z0-9._-]{1,60})?)$'),
  kind text not null check (kind in ('task', 'question', 'answer', 'result', 'handoff', 'note')),
  area text check (area ~ '^[a-z][a-z0-9_-]{0,39}$'),
  ref text check (char_length(ref) <= 120),
  body text not null check (char_length(body) between 1 and 2000),
  status text not null default 'open' check (status in ('open', 'taken', 'done', 'declined')),
  reply_to bigint references public.agent_messages (id),
  taken_by text check (taken_by ~ '^(claude|antigravity)(:[A-Za-z0-9._-]{1,60})?$'),
  taken_at timestamptz
);

-- One row per area, so it has at most one holder.
create table if not exists public.agent_claims (
  area text primary key check (area ~ '^[a-z][a-z0-9_-]{0,39}$'),
  holder text not null check (holder ~ '^(claude|antigravity):[A-Za-z0-9._-]{1,60}$'),
  run text not null check (run ~ '^[A-Za-z0-9._-]{1,60}$'),
  claimed_at timestamptz not null default now(),
  expires_at timestamptz not null
);

alter table public.agent_messages enable row level security;
alter table public.agent_claims enable row level security;
revoke all on public.agent_messages, public.agent_claims from public, anon, authenticated;
revoke all on sequence public.agent_messages_id_seq from public, anon, authenticated;
grant all on public.agent_messages, public.agent_claims to service_role;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Takes an area, or renews it for its holder. The upsert locks the row, so of two callers one
-- wins. An expired claim is free: a run that died cannot keep an area.
create or replace function private.agent_claim(p_area text, p_holder text, p_run text, p_minutes int default 120) returns jsonb
  language plpgsql set search_path = '' as $$
declare
  r public.agent_claims;
begin
  if p_minutes is null or p_minutes < 1 or p_minutes > 720 then
    raise exception 'minutes: 1 to 720';
  end if;
  insert into public.agent_claims as c (area, holder, run, claimed_at, expires_at)
  values (p_area, p_holder, p_run, now(), now() + make_interval(mins => p_minutes))
  on conflict (area) do update set
    holder = excluded.holder,
    run = excluded.run,
    claimed_at = case when c.holder = excluded.holder and c.expires_at > now() then c.claimed_at else excluded.claimed_at end,
    expires_at = excluded.expires_at
  where c.holder = excluded.holder or c.expires_at <= now()
  returning * into r;
  if found then
    return jsonb_build_object('claimed', true, 'area', r.area, 'holder', r.holder, 'expires_at', r.expires_at);
  end if;
  select * into r from public.agent_claims c where c.area = p_area;
  return jsonb_build_object('claimed', false, 'area', p_area, 'holder', r.holder, 'expires_at', r.expires_at);
end;
$$;
revoke all on function private.agent_claim(text, text, text, int) from public, anon, authenticated;
