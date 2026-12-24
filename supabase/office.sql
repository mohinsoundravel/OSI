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
drop policy if exists "viewers read" on public.office_docs;
create policy "viewers read" on public.office_docs for select to authenticated
  using (exists (select 1 from public.office_viewers v where v.user_id = (select auth.uid())));

alter publication supabase_realtime add table public.office_docs;
