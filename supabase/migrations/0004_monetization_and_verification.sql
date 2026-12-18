-- 0004_monetization_and_verification

-- ----------------------------------------------------------- monetization (Apple IAP)
create table public.subscriptions (
  id                          uuid primary key default gen_random_uuid(),
  user_id                     uuid not null references public.users(id) on delete cascade,
  tier                        text not null check (tier in ('premium','elite')),
  product_id                  text not null,
  billing_period              text not null check (billing_period in ('monthly','annual')),
  apple_original_transaction_id text not null unique,
  latest_transaction_id       text,
  environment                 text not null check (environment in ('Sandbox','Production','Xcode')),
  status                      text not null check (status in ('active','in_grace','billing_retry','expired','revoked','refunded')),
  is_trial                    boolean not null default false,
  auto_renew                  boolean not null default true,
  purchased_at                timestamptz not null,
  expires_at                  timestamptz not null,
  last_verified_at            timestamptz not null default now(),
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now()
);
create index subscriptions_user_idx on public.subscriptions (user_id, expires_at desc);
create trigger subscriptions_updated before update on public.subscriptions for each row execute function app.set_updated_at();

create table public.subscription_entitlements (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.users(id) on delete cascade,
  entitlement     text not null check (entitlement in ('premium','elite')),
  source          text not null check (source in ('apple','promo','admin')),
  subscription_id uuid references public.subscriptions(id) on delete set null,
  starts_at       timestamptz not null default now(),
  ends_at         timestamptz not null,
  revoked_at      timestamptz,
  created_at      timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index subscription_entitlements_user_idx on public.subscription_entitlements (user_id, ends_at desc);

create table public.payments (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references public.users(id) on delete cascade,
  subscription_id      uuid references public.subscriptions(id) on delete set null,
  kind                 text not null check (kind in ('subscription','super_likes','boost')),
  apple_transaction_id text not null unique,                      -- idempotency: a transaction is credited once
  product_id           text not null,
  amount_micros        bigint,
  currency             char(3),
  state                text not null default 'paid' check (state in ('paid','refunded','revoked')),
  created_at           timestamptz not null default now()
);
create index payments_user_idx on public.payments (user_id, created_at desc);

-- Consumables (Super Likes, boost tokens) as an append-only ledger.
create table public.credit_ledger (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.users(id) on delete cascade,
  kind       text not null check (kind in ('super_like','boost')),
  delta      integer not null check (delta <> 0),
  reason     text not null check (reason in ('purchase','weekly_grant','spend','refund','admin')),
  payment_id uuid references public.payments(id) on delete set null,
  created_at timestamptz not null default now()
);
create index credit_ledger_user_idx on public.credit_ledger (user_id, kind);
create trigger credit_ledger_append_only before update or delete on public.credit_ledger
  for each row execute function app.deny_mutation();

create table public.boosts (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users(id) on delete cascade,
  source     text not null check (source in ('purchase','subscription','admin')),
  starts_at  timestamptz not null default now(),
  ends_at    timestamptz not null,
  created_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index boosts_active_idx on public.boosts (user_id, ends_at desc);

-- App Store Server Notifications V2: replay protection + audit
create table public.apple_notification_events (
  notification_uuid text primary key,
  notification_type text not null,
  subtype           text,
  original_transaction_id text,
  signed_date       timestamptz,
  received_at       timestamptz not null default now(),
  processed_at      timestamptz,
  error             text
);

create or replace function app.current_tier(p_user uuid) returns text
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select coalesce(
    (select e.entitlement from public.subscription_entitlements e
      where e.user_id = p_user and e.revoked_at is null
        and now() >= e.starts_at and now() < e.ends_at
      order by case e.entitlement when 'elite' then 2 else 1 end desc limit 1),
    'free')
$$;

-- ----------------------------------------------------------- identity & photo verification
-- Raw identity documents and biometric templates are NEVER stored here; the specialist
-- provider holds them. We keep only outcome metadata and a mandatory deletion date.
create table public.verification_sessions (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references public.users(id) on delete cascade,
  kind                text not null check (kind in ('selfie','identity')),
  provider            text not null,
  provider_session_id text unique,
  nonce_hash          bytea not null,                       -- hash of per-session nonce (anti-replay)
  state               text not null default 'created'
                      check (state in ('created','in_progress','completed','failed','expired','review_required')),
  consent_recorded    boolean not null default false,
  created_at          timestamptz not null default now(),
  expires_at          timestamptz not null default (now() + interval '30 minutes'),
  consumed_at         timestamptz
);
create index verification_sessions_user_idx on public.verification_sessions (user_id, created_at desc);

create table public.verification_provider_events (
  id            bigint generated always as identity primary key,
  provider      text not null,
  event_id      text not null,
  session_id    uuid references public.verification_sessions(id) on delete set null,
  signature_valid boolean not null,
  payload       jsonb not null default '{}'::jsonb,          -- minimised: outcome + reason codes only
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  unique (provider, event_id)                                -- anti-replay: each event is processed once
);

create table public.verification_status (
  user_id        uuid primary key references public.users(id) on delete cascade,
  state          text not null default 'none'
                 check (state in ('none','pending','verified','failed','review_required')),
  verified_at    timestamptz,
  expires_at     timestamptz,
  risk_level     text not null default 'low' check (risk_level in ('low','medium','high')),
  last_session_id uuid references public.verification_sessions(id) on delete set null,
  updated_at     timestamptz not null default now(),
  check (state <> 'verified' or verified_at is not null)
);
create trigger verification_status_updated before update on public.verification_status
  for each row execute function app.set_updated_at();

create table public.profile_verifications (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  session_id     uuid references public.verification_sessions(id) on delete set null,
  method         text not null check (method in ('selfie_liveness','photo_match')),
  state          text not null check (state in ('pending','verified','failed','review_required')),
  liveness_passed boolean,
  face_match_score numeric(5,4) check (face_match_score between 0 and 1),
  failure_codes  text[] not null default '{}',
  created_at     timestamptz not null default now(),
  decided_at     timestamptz
);
create index profile_verifications_user_idx on public.profile_verifications (user_id, created_at desc);

create table public.identity_verifications (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references public.users(id) on delete cascade,
  session_id         uuid references public.verification_sessions(id) on delete set null,
  state              text not null check (state in ('pending','verified','failed','review_required')),
  document_country   char(2),
  document_type      text check (document_type in ('passport','national_id','driving_licence','residence_permit')),
  document_expires_on date,
  age_confirmed      boolean,
  fraud_signals      text[] not null default '{}',
  decided_at         timestamptz,
  retention_delete_at timestamptz not null default (now() + interval '30 days'),
  created_at         timestamptz not null default now()
);
create index identity_verifications_user_idx on public.identity_verifications (user_id, created_at desc);

create table public.verification_audit_logs (
  id         bigint generated always as identity primary key,
  user_id    uuid not null,
  actor_id   uuid,
  actor_kind text not null check (actor_kind in ('user','provider','system','staff')),
  event      text not null,
  detail     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index verification_audit_user_idx on public.verification_audit_logs (user_id, id desc);
create trigger verification_audit_append_only before update or delete on public.verification_audit_logs
  for each row execute function app.deny_mutation();

create table public.verification_appeals (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  session_id  uuid references public.verification_sessions(id) on delete set null,
  statement   text not null check (char_length(statement) between 10 and 2000),
  status      text not null default 'open' check (status in ('open','in_review','upheld','overturned')),
  reviewed_by uuid references auth.users(id),
  decided_at  timestamptz,
  created_at  timestamptz not null default now()
);

-- Public, non-sensitive badge flag: true only for an unexpired server-confirmed verification.
create or replace function app.is_verified(p_user uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.verification_status v
                  where v.user_id = p_user and v.state = 'verified'
                    and (v.expires_at is null or v.expires_at > now()))
$$;
