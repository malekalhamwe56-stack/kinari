-- 0001_foundation: extensions, enums, helpers, identity, consent, privacy, audit
-- Target: PostgreSQL 15+ with PostGIS (Supabase compatible).

create schema if not exists extensions;
create extension if not exists postgis;
create extension if not exists pgcrypto;
create extension if not exists citext;
create extension if not exists pg_trgm;

create schema if not exists app;
comment on schema app is 'Internal helper functions. Not exposed through the public API.';
grant usage on schema app to authenticated, service_role;

-- ---------------------------------------------------------------- enums
create type public.account_status    as enum ('pending','active','suspended','banned','deleted');
create type public.relationship_mode as enum ('casual','serious');
create type public.visibility_level  as enum ('private','matches','everyone');
create type public.staff_role        as enum ('administrator','moderator','support_agent','analyst');

-- ---------------------------------------------------------------- helpers
create or replace function app.set_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

create or replace function app.deny_mutation() returns trigger
language plpgsql as $$
begin raise exception 'table % is append-only', tg_table_name using errcode = '42501'; end $$;

-- Snap coordinates to a ~1.1 km grid. Exact GPS is never persisted.
create or replace function app.snap_point(lat double precision, lon double precision)
returns geography language sql immutable parallel safe set search_path = public, extensions, pg_temp as $$
  select st_setsrid(st_makepoint(round(lon::numeric, 2)::double precision,
                                 round(lat::numeric, 2)::double precision), 4326)::geography
$$;

-- Distance shown to other users is bucketed (never exact).
create or replace function app.distance_bucket_km(meters double precision)
returns integer language sql immutable parallel safe as $$
  select case when meters is null then null
              when meters < 5000 then 5
              else (ceil(meters / 5000.0) * 5)::integer end
$$;

create or replace function app.age_on(dob date, on_day date default current_date)
returns integer language sql immutable parallel safe as $$
  select extract(year from age(on_day, dob))::integer
$$;

-- ---------------------------------------------------------------- jurisdiction rules
create table public.jurisdiction_rules (
  country_code                char(2) primary key,
  min_age                     smallint not null default 18 check (min_age >= 18),
  requires_id_verification    boolean  not null default false,
  biometric_consent_required  boolean  not null default true,
  data_residency_region       text,
  notes                       text,
  legal_review_status         text not null default 'not_reviewed'
                              check (legal_review_status in ('not_reviewed','in_review','approved')),
  updated_at                  timestamptz not null default now()
);
comment on table public.jurisdiction_rules is
  'Configurable per-country rules. legal_review_status must be approved by counsel before launch in that country.';

-- ---------------------------------------------------------------- users
create table public.users (
  id                    uuid primary key references auth.users(id) on delete cascade,
  status                public.account_status not null default 'pending',
  date_of_birth         date,
  age_verified_at       timestamptz,
  preferred_language    text not null default 'en'
                        check (preferred_language in ('en','ar','nl','fr','es','de','it','pt','tr')),
  country_code          char(2),
  email_verified_at     timestamptz,
  phone_verified_at     timestamptz,
  onboarding_step       smallint not null default 1 check (onboarding_step between 1 and 14),
  onboarding_state      jsonb not null default '{}'::jsonb,
  suspended_until       timestamptz,
  status_reason         text,
  deletion_requested_at timestamptz,
  last_active_at        timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index users_status_idx on public.users (status);
create index users_last_active_idx on public.users (last_active_at desc) where status = 'active';
create trigger users_updated before update on public.users for each row execute function app.set_updated_at();

create or replace function app.enforce_min_age() returns trigger
language plpgsql as $$
declare required smallint;
begin
  if new.date_of_birth is null then return new; end if;
  select coalesce((select min_age from public.jurisdiction_rules where country_code = new.country_code), 18)
    into required;
  if app.age_on(new.date_of_birth) < required then
    raise exception 'user must be at least % years old', required using errcode = '22023';
  end if;
  return new;
end $$;
create trigger users_min_age before insert or update of date_of_birth, country_code on public.users
  for each row execute function app.enforce_min_age();

create table public.user_sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.users(id) on delete cascade,
  device_id     text not null,
  platform      text not null default 'ios' check (platform in ('ios','android','web')),
  apns_token    text,
  app_version   text,
  ip_prefix_hash bytea,            -- hash of truncated IP; raw IPs are not stored
  user_agent    text,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  revoked_at    timestamptz,
  unique (user_id, device_id)
);
create index user_sessions_user_idx on public.user_sessions (user_id) where revoked_at is null;

-- ---------------------------------------------------------------- consent (append-only)
create table public.user_consents (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references public.users(id) on delete cascade,
  consent_type   text not null check (consent_type in (
                   'terms','privacy','biometric_verification','identity_document_processing',
                   'ai_processing','ai_conversation_analysis','personality_assessment',
                   'analytics','marketing','precise_location','video_processing')),
  granted        boolean not null,
  policy_version text not null,
  source         text not null default 'app',
  jurisdiction   char(2),
  recorded_at    timestamptz not null default now()
);
create index user_consents_latest_idx on public.user_consents (user_id, consent_type, id desc);
create trigger user_consents_append_only before update or delete on public.user_consents
  for each row execute function app.deny_mutation();

-- latest decision wins; absence of a row means NO consent
create or replace function app.has_consent(p_user uuid, p_type text) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select coalesce((select granted from public.user_consents
                    where user_id = p_user and consent_type = p_type
                    order by id desc limit 1), false)
$$;

-- ---------------------------------------------------------------- privacy settings
create table public.privacy_settings (
  user_id                 uuid primary key references public.users(id) on delete cascade,
  show_age                boolean not null default true,
  show_distance           boolean not null default true,
  show_online_status      boolean not null default false,
  discoverable            boolean not null default true,
  incognito               boolean not null default false,   -- Elite only; enforced server-side
  send_read_receipts      boolean not null default true,
  show_typing_indicator   boolean not null default true,
  record_profile_visits   boolean not null default false,   -- opt-in both ways
  analytics_opt_in        boolean not null default false,
  updated_at              timestamptz not null default now()
);
create trigger privacy_settings_updated before update on public.privacy_settings
  for each row execute function app.set_updated_at();

-- ---------------------------------------------------------------- staff + audit
create table public.staff_roles (
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       public.staff_role not null,
  granted_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (user_id, role)
);

create or replace function app.has_staff_role(p_roles public.staff_role[] default null)
returns boolean language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.staff_roles s
                  where s.user_id = auth.uid()
                    and (p_roles is null or s.role = any (p_roles)))
$$;

create table public.audit_logs (
  id          bigint generated always as identity primary key,
  actor_id    uuid,
  actor_role  text,
  action      text not null,
  target_type text,
  target_id   text,
  metadata    jsonb not null default '{}'::jsonb,
  ip_prefix_hash bytea,
  created_at  timestamptz not null default now(),
  prev_hash   bytea,
  row_hash    bytea
);
create index audit_logs_target_idx on public.audit_logs (target_type, target_id, id desc);
create index audit_logs_actor_idx  on public.audit_logs (actor_id, id desc);

-- Tamper-evident hash chain. Serialised with an advisory lock (admin-rate writes only).
create or replace function app.audit_chain() returns trigger
language plpgsql set search_path = public, extensions, pg_temp as $$
declare prev bytea;
begin
  perform pg_advisory_xact_lock(727001);
  select row_hash into prev from public.audit_logs order by id desc limit 1;
  new.created_at := clock_timestamp();
  new.prev_hash  := prev;
  new.row_hash   := digest(
      coalesce(prev, '\x'::bytea) ||
      convert_to(concat_ws('|', new.actor_id::text, new.actor_role, new.action, new.target_type,
                           new.target_id, new.metadata::text, new.created_at::text), 'UTF8'),
      'sha256');
  return new;
end $$;
create trigger audit_logs_chain before insert on public.audit_logs
  for each row execute function app.audit_chain();
create trigger audit_logs_immutable before update or delete on public.audit_logs
  for each row execute function app.deny_mutation();
create trigger audit_logs_no_truncate before truncate on public.audit_logs
  for each statement execute function app.deny_mutation();

create or replace function app.verify_audit_chain() returns boolean
language plpgsql stable set search_path = public, extensions, pg_temp as $$
declare r record; prev bytea := null; expected bytea;
begin
  for r in select * from public.audit_logs order by id loop
    expected := digest(coalesce(prev, '\x'::bytea) ||
      convert_to(concat_ws('|', r.actor_id::text, r.actor_role, r.action, r.target_type,
                           r.target_id, r.metadata::text, r.created_at::text), 'UTF8'), 'sha256');
    if r.prev_hash is distinct from prev or r.row_hash <> expected then return false; end if;
    prev := r.row_hash;
  end loop;
  return true;
end $$;

create or replace function app.write_audit(p_actor uuid, p_role text, p_action text,
                                           p_target_type text, p_target_id text, p_meta jsonb default '{}')
returns void language sql security definer set search_path = public, extensions, pg_temp as $$
  insert into public.audit_logs (actor_id, actor_role, action, target_type, target_id, metadata)
  values (p_actor, p_role, p_action, p_target_type, p_target_id, coalesce(p_meta, '{}'::jsonb))
$$;
