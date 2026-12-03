-- tideline on Supabase: the change log, receipts and the functions the adapter calls (docs/protocol.md).
-- Copy it into the host app's supabase/migrations/, then attach `tideline_track` to each synced table:
--   create trigger tideline after insert or update or delete on public.notes
--     for each row execute function public.tideline_track('note', 'scope');
-- A synced table has a uuid `id` and a text column naming its scope (the trigger's second argument).
--
-- The log is written by that trigger, in the transaction of the write that fires it, so a row and its
-- entry commit together whoever writes it: a command, the host's own services, an admin in Studio.
-- Tombstones are the trigger's delete entries; Realtime has no part in it.

/** One per scope: its last `seq`, and its epoch. Every writer locks it until it commits, so `seq` rises in commit order. */
create table public.tideline_counters (
  scope text primary key,
  last_seq bigint not null default 0,
  epoch text not null default gen_random_uuid()::text
);

/** The change log: one entry per committed change to a row, tombstones included (D7). */
create table public.tideline_changes (
  scope text not null,
  seq bigint not null,
  kind text not null,
  object_id uuid not null,
  version integer not null,
  deleted boolean not null default false,
  -- The command whose write this was, if any: a claim that outlives its runner is settled from it.
  command_id uuid,
  -- The writing transaction: a row written twice in one gets one entry.
  xact xid8 not null default pg_current_xact_id(),
  primary key (scope, seq)
);
create index tideline_changes_object on public.tideline_changes (scope, kind, object_id, seq);
create index tideline_changes_command on public.tideline_changes (command_id) where command_id is not null;

/** A command's receipt, keyed by its id. `receipt` is null while it runs under `token`. `json`, not `jsonb`: a replay answers it byte for byte. */
create table public.tideline_receipts (
  command_id uuid primary key,
  scope text not null,
  receipt json,
  token uuid,
  -- The running command's base versions, `[{kind, id, version}]`: its writes are checked against them.
  bases json not null default '[]',
  claimed_at timestamptz not null default now()
);

-- Only the functions below touch these: no policy, so RLS refuses every other caller but service_role.
alter table public.tideline_counters enable row level security;
alter table public.tideline_changes enable row level security;
alter table public.tideline_receipts enable row level security;
revoke all on public.tideline_counters, public.tideline_changes, public.tideline_receipts
  from anon, authenticated;

/**
 * Numbers one change to a row: the scope's next `seq` and the row's next version, unless the
 * transaction already logged that row (one version per write; a row it created and now deletes
 * never existed, so it leaves no entry). A write made for a command carries the adapter's
 * `x-tideline-command` header (`{id, token}`): it must hold the command's claim, and every row the
 * command was based on (stored with the claim) must still be at its version (or moved only by this command), checked under the
 * scope's counter lock so nothing lands between the check and the commit.
 */
create function public.tideline_record_change(p_scope text, p_kind text, p_id uuid, p_deleted boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  cmd json := (nullif(current_setting('request.headers', true), '')::json ->> 'x-tideline-command')::json;
  cmd_id uuid := (cmd ->> 'id')::uuid;
  claim record;
  mine record;
  v_seq bigint;
  v_version integer;
begin
  if cmd is not null then
    -- FOR SHARE: a takeover of this claim waits until this write commits or rolls back.
    select r.scope, r.bases into claim from public.tideline_receipts r
      where r.command_id = cmd_id and r.token = (cmd ->> 'token')::uuid and r.receipt is null
      for share;
    if not found then
      raise exception 'tideline: command % is not running under this claim', cmd_id
        using errcode = 'PT503';
    end if;
    insert into public.tideline_counters as c (scope) values (claim.scope)
      on conflict (scope) do update set last_seq = c.last_seq;
    if exists (
      select 1
      from json_array_elements(claim.bases) b
      left join lateral (
        select e.version, e.command_id from public.tideline_changes e
        where e.scope = claim.scope and e.kind = b ->> 'kind' and e.object_id = (b ->> 'id')::uuid
        order by e.seq desc limit 1
      ) last on true
      where last.version is distinct from (b ->> 'version')::integer
        and last.command_id is distinct from cmd_id
    ) then
      raise exception 'tideline: version conflict' using errcode = 'PT409';
    end if;
  end if;

  insert into public.tideline_counters as c (scope) values (p_scope)
    on conflict (scope) do update set last_seq = c.last_seq;

  select e.seq, e.version into mine from public.tideline_changes e
    where e.scope = p_scope and e.kind = p_kind and e.object_id = p_id and e.xact = pg_current_xact_id()
    order by e.seq desc limit 1;
  if found then
    if p_deleted and mine.version = 1 then
      delete from public.tideline_changes where scope = p_scope and seq = mine.seq;
    else
      update public.tideline_changes set deleted = p_deleted where scope = p_scope and seq = mine.seq;
    end if;
    return;
  end if;

  update public.tideline_counters set last_seq = last_seq + 1 where scope = p_scope
    returning last_seq into v_seq;
  select coalesce(max(e.version), 0) + 1 into v_version from public.tideline_changes e
    where e.scope = p_scope and e.kind = p_kind and e.object_id = p_id;
  insert into public.tideline_changes (scope, seq, kind, object_id, version, deleted, command_id)
    values (p_scope, v_seq, p_kind, p_id, v_version, p_deleted, cmd_id);
end
$$;

/** The trigger: `tideline_track('<kind>', '<scope column>')`. A row moved to another scope is a delete there. */
create function public.tideline_track()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  kind text := tg_argv[0];
  col text := coalesce(tg_argv[1], 'scope');
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
begin
  if o is not null and (n is null or n ->> col is distinct from o ->> col or n ->> 'id' is distinct from o ->> 'id') then
    perform public.tideline_record_change(o ->> col, kind, (o ->> 'id')::uuid, true);
  end if;
  if n is not null then
    perform public.tideline_record_change(n ->> col, kind, (n ->> 'id')::uuid, false);
  end if;
  return null;
end
$$;

/**
 * Settles a claim: an accepted receipt gets its `seq` (its own last entry in the scope, else the
 * scope's last), anything else is stored as given. A claim this token no longer holds answers the
 * receipt that stands, or null while another runner has it.
 */
create function public.tideline_finish(p_command uuid, p_token uuid, p_receipt json)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text;
  v_seq bigint;
  v_receipt json := p_receipt;
begin
  select r.scope into v_scope from public.tideline_receipts r
    where r.command_id = p_command and r.token = p_token and r.receipt is null
    for update;
  if not found then
    return (select r.receipt from public.tideline_receipts r where r.command_id = p_command);
  end if;
  if p_receipt ->> 'status' = 'accepted' then
    v_seq := coalesce(
      (select max(e.seq) from public.tideline_changes e where e.scope = v_scope and e.command_id = p_command),
      (select max(e.seq) from public.tideline_changes e where e.scope = v_scope),
      0);
    v_receipt := case when p_receipt -> 'result' is null
      then json_build_object('id', p_command, 'status', 'accepted', 'seq', v_seq)
      else json_build_object('id', p_command, 'status', 'accepted', 'seq', v_seq, 'result', p_receipt -> 'result')
    end;
  end if;
  update public.tideline_receipts set receipt = v_receipt, token = null where command_id = p_command;
  return v_receipt;
end
$$;

/**
 * Claims a command id for one run: `{token}` to run it under, `{receipt}` to answer instead (its
 * first, or `command_id_in_use` for another scope's), or `{running: true}` while another runner
 * holds it. A claim older than `p_stale_after` lost its runner: if any of its writes committed it
 * ran, and settles as accepted; else the caller takes it over.
 */
create function public.tideline_claim(p_command uuid, p_scope text, p_bases json, p_stale_after interval)
returns json
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.tideline_receipts;
  v_token uuid := gen_random_uuid();
begin
  insert into public.tideline_receipts (command_id, scope, token, bases)
    values (p_command, p_scope, v_token, coalesce(p_bases, '[]'))
    on conflict do nothing;
  if found then
    return json_build_object('token', v_token);
  end if;
  select * into r from public.tideline_receipts where command_id = p_command for update;
  if r.scope <> p_scope then
    -- Never reveal another scope's receipt.
    return json_build_object('receipt',
      json_build_object('id', p_command, 'status', 'rejected', 'code', 'command_id_in_use'));
  end if;
  if r.receipt is not null then
    return json_build_object('receipt', r.receipt);
  end if;
  if r.claimed_at > now() - p_stale_after then
    return json_build_object('running', true);
  end if;
  if exists (select 1 from public.tideline_changes e where e.command_id = p_command) then
    return json_build_object('receipt', public.tideline_finish(p_command, r.token,
      json_build_object('status', 'accepted')));
  end if;
  update public.tideline_receipts set token = v_token, bases = coalesce(p_bases, '[]'), claimed_at = now()
    where command_id = p_command;
  return json_build_object('token', v_token);
end
$$;

/** Gives up a claim after a failure that says nothing about the command: settled as accepted if a write committed, else dropped. */
create function public.tideline_release(p_command uuid, p_token uuid)
returns json
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Locked first: a write still open under this claim holds it FOR SHARE, so this waits for that
  -- write to commit or roll back, and the check below sees it.
  perform from public.tideline_receipts r
    where r.command_id = p_command and r.token = p_token and r.receipt is null
    for update;
  if not found then
    return (select r.receipt from public.tideline_receipts r where r.command_id = p_command);
  end if;
  if exists (select 1 from public.tideline_changes e where e.command_id = p_command) then
    return public.tideline_finish(p_command, p_token, json_build_object('status', 'accepted'));
  end if;
  delete from public.tideline_receipts where command_id = p_command;
  return null;
end
$$;

/** A push's claims, finishes and releases in one request each. `[{id, base_versions}]` → `tideline_claim` per command, in order. */
create function public.tideline_claim_all(p_commands json, p_scope text, p_stale_after interval default '10 minutes')
returns json
language sql
security definer
set search_path = ''
as $$
  select coalesce(json_agg(public.tideline_claim(
      (u.c ->> 'id')::uuid, p_scope, u.c -> 'base_versions', p_stale_after) order by u.n), '[]')
  from json_array_elements(p_commands) with ordinality u(c, n)
$$;

/** `[{command, token, receipt}]` → each `tideline_finish`'s answer, in order. */
create function public.tideline_finish_all(p_settle json)
returns json
language sql
security definer
set search_path = ''
as $$
  select coalesce(json_agg(public.tideline_finish(
      (u.s ->> 'command')::uuid, (u.s ->> 'token')::uuid, u.s -> 'receipt') order by u.n), '[]')
  from json_array_elements(p_settle) with ordinality u(s, n)
$$;

/** `[{command, token}]` → each `tideline_release`'s answer, in order. */
create function public.tideline_release_all(p_claims json)
returns json
language sql
security definer
set search_path = ''
as $$
  select coalesce(json_agg(public.tideline_release(
      (u.s ->> 'command')::uuid, (u.s ->> 'token')::uuid) order by u.n), '[]')
  from json_array_elements(p_claims) with ordinality u(s, n)
$$;

/** A command id's receipt without claiming it: its first, `command_id_in_use`, or null. */
create function public.tideline_receipt(p_command uuid, p_scope text)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select case when r.scope <> p_scope
    then json_build_object('id', p_command, 'status', 'rejected', 'code', 'command_id_in_use')
    else r.receipt end
  from public.tideline_receipts r where r.command_id = p_command
$$;

/**
 * The current versions of these rows (`[{kind, id, version, mine}]`), for those that have any.
 * `mine`: its last change was `p_command`'s own, which the trigger doesn't count as a conflict.
 */
create function public.tideline_versions(p_scope text, p_refs json, p_command uuid default null)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(json_agg(json_build_object('kind', b ->> 'kind', 'id', b ->> 'id', 'version', last.version,
      'mine', coalesce(last.command_id = p_command, false))), '[]')
  from json_array_elements(p_refs) b
  cross join lateral (
    select e.version, e.command_id from public.tideline_changes e
    where e.scope = p_scope and e.kind = b ->> 'kind' and e.object_id = (b ->> 'id')::uuid
    order by e.seq desc limit 1
  ) last
$$;

/**
 * One page of the log after `since`, in one snapshot: the scope's epoch, whether the client starts
 * over, the page's last `seq`, and each row it names once, at its last version in the page, in first-change
 * order (`entries`: `[{kind, id, version, deleted}]`). The adapter fetches the live rows' data.
 */
create function public.tideline_pull(p_scope text, p_since bigint, p_epoch text, p_limit integer)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_epoch text := coalesce((select c.epoch from public.tideline_counters c where c.scope = p_scope), 'empty');
  -- Past the log's end: the data was restored to an earlier point.
  v_reset boolean := p_since > 0 and (p_epoch is distinct from v_epoch or not exists (
    select 1 from public.tideline_changes e where e.scope = p_scope and e.seq >= p_since));
  v_since bigint := case when v_reset then 0 else p_since end;
  v_more boolean;
  v_seq bigint;
  v_entries json;
begin
  select count(*) > p_limit, coalesce(max(seq) filter (where n <= p_limit), v_since)
    into v_more, v_seq
    from (
      select e.seq, row_number() over (order by e.seq) as n from public.tideline_changes e
      where e.scope = p_scope and e.seq > v_since order by e.seq limit p_limit + 1
    ) page;
  select coalesce(json_agg(json_build_object(
      'kind', f.kind, 'id', f.object_id, 'version', last.version, 'deleted', last.deleted) order by f.first_seq), '[]')
    into v_entries
    from (
      select e.kind, e.object_id, min(e.seq) as first_seq from public.tideline_changes e
      where e.scope = p_scope and e.seq > v_since and e.seq <= v_seq
      group by e.kind, e.object_id
    ) f
    cross join lateral (
      select e.version, e.deleted from public.tideline_changes e
      where e.scope = p_scope and e.kind = f.kind and e.object_id = f.object_id and e.seq <= v_seq
      order by e.seq desc limit 1
    ) last;
  return json_build_object('seq', v_seq, 'epoch', v_epoch, 'has_more', v_more, 'reset', v_reset,
    'entries', v_entries);
end
$$;

/** Where a scope is now: its last change's `seq`, and its epoch, as one pair that existed. */
create function public.tideline_position(p_scope text)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select json_build_object('scope', p_scope,
    'seq', coalesce((select max(e.seq) from public.tideline_changes e where e.scope = p_scope), 0),
    'epoch', coalesce((select c.epoch from public.tideline_counters c where c.scope = p_scope), 'empty'))
$$;

/** Who may see what changed, or the scope's data was replaced: every client of it starts over (D9). */
create function public.tideline_bump_epoch(p_scope text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.tideline_counters as c (scope) values (p_scope)
    on conflict (scope) do update set epoch = gen_random_uuid()::text
$$;

-- Supabase grants new functions to anon and authenticated by default: only the server's
-- service_role key calls these. The trigger runs whoever writes; firing it needs no grant.
revoke execute on function
  public.tideline_record_change(text, text, uuid, boolean),
  public.tideline_track(),
  public.tideline_finish(uuid, uuid, json),
  public.tideline_claim(uuid, text, json, interval),
  public.tideline_release(uuid, uuid),
  public.tideline_claim_all(json, text, interval),
  public.tideline_finish_all(json),
  public.tideline_release_all(json),
  public.tideline_receipt(uuid, text),
  public.tideline_versions(text, json, uuid),
  public.tideline_pull(text, bigint, text, integer),
  public.tideline_position(text),
  public.tideline_bump_epoch(text)
  from public, anon, authenticated;
grant execute on function
  public.tideline_claim_all(json, text, interval),
  public.tideline_finish_all(json),
  public.tideline_release_all(json),
  public.tideline_receipt(uuid, text),
  public.tideline_versions(text, json, uuid),
  public.tideline_pull(text, bigint, text, integer),
  public.tideline_position(text),
  public.tideline_bump_epoch(text)
  to service_role;
