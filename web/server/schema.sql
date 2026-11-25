-- ================================================================
--  NULL web edition: accounts and data (step W4). for supabase (postgres + supabase auth).
--  apply this file, then compute.sql. tested on real postgres (pglite) in tests/schema.test.js.
--
--  rules that live in the database, so a bug in the server code can't break them:
--  - every row belongs to one account; row-level security lets an account reach only its own rows
--  - an account can edit only its own text (custom instructions, memories, display name). its plan,
--    plan_until and age confirmation are set by the server (service role) or the billing webhook only
--  - signing up without confirming 13+ fails here, even if someone calls the auth api directly
--  - save_project() never overwrites a newer copy of a project (the same 409 rule as the local helper)
-- ================================================================

-- ---------- profiles: one per account, created with the account ----------
create table if not exists public.profiles (
  id                  uuid primary key references auth.users (id) on delete cascade,
  display_name        text not null default '' check (length(display_name) <= 80),
  custom_instructions text not null default '' check (length(custom_instructions) <= 2000),
  memories            jsonb not null default '[]'::jsonb check (jsonb_typeof(memories) = 'array' and jsonb_array_length(memories) <= 100),
  age_confirmed_at    timestamptz not null,
  plan                text not null default 'core' check (plan in ('core', 'deep')),
  plan_until          timestamptz,
  created_at          timestamptz not null default now()
);
alter table public.profiles enable row level security;
drop policy if exists profiles_own_read on public.profiles;
create policy profiles_own_read on public.profiles for select to authenticated using (id = auth.uid());
drop policy if exists profiles_own_update on public.profiles;
create policy profiles_own_update on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (display_name, custom_instructions, memories) on public.profiles to authenticated;   -- not plan, not age

-- the 13+ gate: the sign-up must carry { "age_13_plus": true } in its user metadata
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce((new.raw_user_meta_data ->> 'age_13_plus')::boolean, false) is not true then
    raise exception 'NULL is for people aged 13 and over' using errcode = 'check_violation';
  end if;
  insert into public.profiles (id, age_confirmed_at) values (new.id, now());
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ---------- projects: the same container the local app stores, one row per project ----------
create table if not exists public.projects (
  owner       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id          text not null check (id ~ '^p_[a-z0-9_]{3,40}$'),
  name        text not null default '' check (length(name) <= 120),
  version     integer not null check (version >= 1),
  stage       text not null,
  state       jsonb not null,
  versions    jsonb not null default '[]'::jsonb,
  patch_log   jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now(),
  primary key (owner, id),
  check (octet_length(state::text) + octet_length(versions::text) + octet_length(patch_log::text) < 8000000)
);
alter table public.projects enable row level security;
drop policy if exists projects_own on public.projects;
create policy projects_own on public.projects for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.projects from anon, authenticated;
grant select, delete on public.projects to authenticated;   -- writes go through save_project()

-- save one project. runs as the caller, so row-level security still applies.
-- refused (conflict) when the stored copy is newer: a higher version, the same version with other content,
-- or a longer patch log. the server validates the state with null_state.js before calling this.
create or replace function public.save_project(p_id text, p_state jsonb, p_versions jsonb, p_patch_log jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare me uuid := auth.uid(); old public.projects; v integer := (p_state ->> 'version')::integer;
begin
  if me is null then raise exception 'not signed in' using errcode = 'insufficient_privilege'; end if;
  if p_state ->> 'id' is distinct from p_id then raise exception 'state id and project id differ' using errcode = 'check_violation'; end if;
  select * into old from public.projects where owner = me and id = p_id for update;
  if found and (old.version > v or (old.version = v and old.state <> p_state) or jsonb_array_length(old.patch_log) > jsonb_array_length(p_patch_log)) then
    return jsonb_build_object('ok', false, 'conflict', true, 'version', old.version);
  end if;
  insert into public.projects (owner, id, name, version, stage, state, versions, patch_log, updated_at)
    values (me, p_id, coalesce(p_state #>> '{meta,name}', ''), v, coalesce(p_state #>> '{meta,stage}', ''), p_state, p_versions, p_patch_log, now())
  on conflict (owner, id) do update set name = excluded.name, version = excluded.version, stage = excluded.stage,
    state = excluded.state, versions = excluded.versions, patch_log = excluded.patch_log, updated_at = now();
  return jsonb_build_object('ok', true, 'version', v);
end $$;
grant insert, update on public.projects to authenticated;   -- needed by save_project (security invoker); rls still applies
revoke all on function public.save_project(text, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.save_project(text, jsonb, jsonb, jsonb) to authenticated;

-- ---------- threads (chats): one row per thread, the whole thread as the app keeps it ----------
create table if not exists public.threads (
  owner       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id          text not null check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  project_id  text,
  data        jsonb not null check (octet_length(data::text) < 8000000),
  updated_at  timestamptz not null default now(),
  primary key (owner, id)
);
alter table public.threads enable row level security;
drop policy if exists threads_own on public.threads;
create policy threads_own on public.threads for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.threads from anon, authenticated;
grant select, insert, update, delete on public.threads to authenticated;
create index if not exists threads_owner_updated on public.threads (owner, updated_at desc);
