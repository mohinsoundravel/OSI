-- Live data for the agent office page (office/index.html).
-- One table holds every board document; realtime pushes changes to the page.
create table if not exists public.office_docs (
  collection text not null check (collection in ('agents', 'board', 'log', 'meta')),
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (collection, id)
);

-- Only listed viewers (the owner) can read; nobody can write through the API.
-- Writes come from the orchestrator as the database owner, which bypasses RLS.
create table if not exists public.office_viewers (user_id uuid primary key references auth.users (id) on delete cascade);
alter table public.office_docs enable row level security;
alter table public.office_viewers enable row level security;
revoke all on public.office_viewers from anon, authenticated;

-- The viewer list itself is unreadable, so the check runs as its owner.
create or replace function public.is_office_viewer() returns boolean
  language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.office_viewers v where v.user_id = (select auth.uid()));
$$;
revoke all on function public.is_office_viewer() from public, anon;
grant execute on function public.is_office_viewer() to authenticated;

drop policy if exists "viewers read" on public.office_docs;
create policy "viewers read" on public.office_docs for select to authenticated using ((select public.is_office_viewer()));

alter publication supabase_realtime add table public.office_docs;
