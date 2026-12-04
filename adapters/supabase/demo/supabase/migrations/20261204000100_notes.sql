-- The demo's notes and who may use each scope. RLS decides what each caller's own client may do;
-- the adapter's hooks ask the same membership table.
create table public.scope_members (
  user_id uuid not null references auth.users (id) on delete cascade,
  scope text not null,
  can_write boolean not null default false,
  primary key (user_id, scope)
);
alter table public.scope_members enable row level security;
create policy "members read their own memberships" on public.scope_members
  for select to authenticated using (user_id = (select auth.uid()));

create table public.notes (
  id uuid primary key,
  scope text not null,
  title text not null
);
create index notes_scope on public.notes (scope);
alter table public.notes enable row level security;

create function public.is_member(p_scope text, p_write boolean)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.scope_members m
    where m.user_id = (select auth.uid()) and m.scope = p_scope and (m.can_write or not p_write)
  )
$$;

create policy "members read notes" on public.notes
  for select to authenticated using (public.is_member(scope, false));
create policy "writers add notes" on public.notes
  for insert to authenticated with check (public.is_member(scope, true));
create policy "writers change notes" on public.notes
  for update to authenticated using (public.is_member(scope, true)) with check (public.is_member(scope, true));
create policy "writers delete notes" on public.notes
  for delete to authenticated using (public.is_member(scope, true));

-- Granted explicitly: a project may not hand new tables to the API roles by default.
grant select on public.scope_members to authenticated;
grant all on public.scope_members to service_role;
grant select, insert, update, delete on public.notes to authenticated;
grant all on public.notes to service_role;

create trigger tideline after insert or update or delete on public.notes
  for each row execute function public.tideline_track('note', 'scope');
