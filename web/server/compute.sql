-- ================================================================
--  NULL web edition: Compute Bar storage (step W3, applied to Supabase in step W4)
--  the rules live in web/server/compute.js. postgres only keeps the events and makes the
--  "add only if still under the line" check atomic per user, so parallel requests can't both slip under.
--  tested on real postgres (pglite) in tests/schema.test.js; applied to supabase after schema.sql.
-- ================================================================

create table if not exists compute_events (
  id        bigserial primary key,
  user_id   uuid not null,
  at        timestamptz not null default now(),
  tier      text not null check (tier in ('core', 'deep', 'light')),
  weight    integer not null check (weight >= 0),
  estimate  boolean not null default true          -- true until the real usage replaces it
);
create index if not exists compute_events_user_at on compute_events (user_id, at);
create index if not exists compute_events_at on compute_events (at);

-- only the server (service role) writes. a signed-in user may read their own rows, nothing else
alter table compute_events enable row level security;
drop policy if exists compute_events_own_read on compute_events;
create policy compute_events_own_read on compute_events for select using (auth.uid() = user_id);
-- explicit grants (don't rely on a project's default privileges): accounts read, only the server writes
revoke all on compute_events from anon, authenticated;
grant select on compute_events to authenticated;

-- store.userEvents(user, since)
create or replace function compute_user_events(p_user uuid, p_since timestamptz)
returns setof compute_events language sql stable security definer set search_path = public as $$
  select * from compute_events where user_id = p_user and at > p_since order by at;
$$;

-- store.globalWeight(since): every user together, for the global daily cap
create or replace function compute_global_weight(p_since timestamptz)
returns bigint language sql stable security definer set search_path = public as $$
  select coalesce(sum(weight), 0)::bigint from compute_events where at > p_since;
$$;

-- store.add(event, windowSince, limit): adds the event only if the user's window (light excluded)
-- is still under p_limit. returns the new id, or null when the line was crossed meanwhile
create or replace function compute_add(p_user uuid, p_tier text, p_weight integer, p_window_since timestamptz, p_limit bigint)
returns bigint language plpgsql security definer set search_path = public as $$
declare used bigint; new_id bigint;
begin
  perform pg_advisory_xact_lock(hashtext('compute:' || p_user::text));
  if p_tier <> 'light' and p_limit is not null then
    select coalesce(sum(weight), 0) into used from compute_events
      where user_id = p_user and tier <> 'light' and at > p_window_since;
    if used >= p_limit then return null; end if;
  end if;
  insert into compute_events (user_id, tier, weight) values (p_user, p_tier, p_weight) returning id into new_id;
  return new_id;
end $$;

-- store.settle(id, weight): the real usage replaces the estimate
create or replace function compute_settle(p_id bigint, p_weight integer)
returns void language sql security definer set search_path = public as $$
  update compute_events set weight = p_weight, estimate = false where id = p_id;
$$;

-- the browser never calls these directly: only the server, with the service key
revoke all on function compute_user_events(uuid, timestamptz) from public, anon, authenticated;
revoke all on function compute_global_weight(timestamptz) from public, anon, authenticated;
revoke all on function compute_add(uuid, text, integer, timestamptz, bigint) from public, anon, authenticated;
revoke all on function compute_settle(bigint, integer) from public, anon, authenticated;
-- and say outright that the server may: projects that don't grant new functions to service_role by default
-- would otherwise refuse every call (HTTP 403 from the API)
grant usage on schema public to service_role;
grant execute on function compute_user_events(uuid, timestamptz) to service_role;
grant execute on function compute_global_weight(timestamptz) to service_role;
grant execute on function compute_add(uuid, text, integer, timestamptz, bigint) to service_role;
grant execute on function compute_settle(bigint, integer) to service_role;

-- events older than a day never matter again: a daily job can delete them
-- delete from compute_events where at < now() - interval '2 days';
