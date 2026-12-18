-- 0005_ai_video_system: compatibility engine, video pipeline, AI assistant, admin/system config

-- ----------------------------------------------------------- compatibility
create table public.personality_questions (
  key        text not null,
  version    integer not null,
  dimension  text not null check (dimension in (
               'communication','social','lifestyle','emotional','habits','relationship','aspirations','activities')),
  answer_type text not null check (answer_type in ('scale5','single','multi')),
  prompt     jsonb not null,            -- i18n: {"en": "...", "ar": "..."}
  options    jsonb not null default '[]'::jsonb,
  weight     numeric(4,2) not null default 1.0,
  active     boolean not null default true,
  primary key (key, version)
);

create table public.personality_assessments (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users(id) on delete cascade,
  version      integer not null,
  status       text not null default 'in_progress' check (status in ('in_progress','completed')),
  completed_at timestamptz,
  created_at   timestamptz not null default now()
);
create index personality_assessments_user_idx on public.personality_assessments (user_id, created_at desc);

create table public.personality_answers (
  assessment_id uuid not null references public.personality_assessments(id) on delete cascade,
  question_key  text not null,
  value         jsonb not null,
  answered_at   timestamptz not null default now(),
  primary key (assessment_id, question_key)
);

create table public.compatibility_results (
  id                uuid primary key default gen_random_uuid(),
  user_a            uuid not null references public.users(id) on delete cascade,
  user_b            uuid not null references public.users(id) on delete cascade,
  algorithm_version text not null,
  input_hash        text not null,                          -- cache key: changes when either side's inputs change
  score             smallint not null check (score between 0 and 100),
  confidence        text not null check (confidence in ('low','medium','high')),   -- low when little data
  summary           jsonb not null default '{}'::jsonb,
  computed_at       timestamptz not null default now(),
  expires_at        timestamptz not null default (now() + interval '30 days'),
  check (user_a < user_b),
  unique (user_a, user_b, algorithm_version)
);
create index compatibility_results_b_idx on public.compatibility_results (user_b);

create table public.compatibility_factors (
  result_id  uuid not null references public.compatibility_results(id) on delete cascade,
  factor_key text not null,
  category   text not null check (category in ('interests','lifestyle','relationship_goals','communication','personality','activities')),
  score      smallint not null check (score between 0 and 100),
  weight     numeric(5,4) not null,
  direction  text not null check (direction in ('shared','similar','different')),
  evidence   jsonb not null default '{}'::jsonb,            -- only user-authorised, mutually visible data
  primary key (result_id, factor_key)
);

create table public.compatibility_feedback (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.users(id) on delete cascade,
  result_id  uuid not null references public.compatibility_results(id) on delete cascade,
  rating     smallint not null check (rating in (-1, 1)),
  reason     text check (reason in ('inaccurate','not_my_type','too_different','great_match','other')),
  created_at timestamptz not null default now(),
  unique (user_id, result_id)
);

-- Per-user adaptive factor weights learned only from explicit feedback.
create table public.user_weight_profiles (
  user_id     uuid primary key references public.users(id) on delete cascade,
  weights     jsonb not null default '{}'::jsonb,
  sample_size integer not null default 0,
  updated_at  timestamptz not null default now()
);

create table public.recommendation_history (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references public.users(id) on delete cascade,
  candidate_id uuid not null references public.users(id) on delete cascade,
  source       text not null check (source in ('daily','discovery','compatibility','serious','shared_interests','global','nearby')),
  rank         integer,
  score        smallint,
  surfaced_at  timestamptz not null default now()
);
create index recommendation_history_user_idx on public.recommendation_history (user_id, surfaced_at desc);

-- ----------------------------------------------------------- video pipeline
create table public.video_assets (
  id           uuid primary key default gen_random_uuid(),
  video_id     uuid not null references public.profile_videos(id) on delete cascade,
  owner_id     uuid not null references public.users(id) on delete cascade,
  rendition    text not null check (rendition in ('original','mp4_720','mp4_480','hls_master','poster','thumb')),
  storage_path text not null,                               -- private bucket; signed URLs only
  bytes        bigint, duration_ms integer, width integer, height integer, codec text,
  created_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  unique (video_id, rendition)
);

create table public.video_processing_jobs (
  id          uuid primary key default gen_random_uuid(),
  video_id    uuid not null references public.profile_videos(id) on delete cascade,
  state       text not null default 'queued' check (state in ('queued','processing','succeeded','failed','dead')),
  attempts    smallint not null default 0,
  max_attempts smallint not null default 5,
  run_after   timestamptz not null default now(),
  locked_by   text,
  locked_at   timestamptz,
  last_error  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index video_jobs_claim_idx on public.video_processing_jobs (run_after) where state in ('queued','failed');

-- Worker queue: FOR UPDATE SKIP LOCKED gives safe concurrent consumers + exponential backoff.
create or replace function app.claim_video_job(p_worker text, p_lease interval default interval '10 minutes')
returns setof public.video_processing_jobs language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare j public.video_processing_jobs;
begin
  select * into j from public.video_processing_jobs
   where (state in ('queued','failed') and run_after <= now() and attempts < max_attempts)
      or (state = 'processing' and locked_at < now() - p_lease and attempts < max_attempts)   -- reclaim crashed workers
   order by run_after limit 1 for update skip locked;
  if not found then return; end if;
  update public.video_processing_jobs
     set state = 'processing', attempts = attempts + 1, locked_by = p_worker, locked_at = now(), updated_at = now()
   where id = j.id returning * into j;
  return next j;
end $$;

create or replace function app.fail_video_job(p_job uuid, p_error text) returns void
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  update public.video_processing_jobs
     set state = case when attempts >= max_attempts then 'dead' else 'failed' end,
         last_error = left(p_error, 1000),
         run_after = now() + (interval '30 seconds' * power(2, attempts)),
         locked_by = null, locked_at = null, updated_at = now()
   where id = p_job;
end $$;

create table public.video_moderation_results (
  id                    uuid primary key default gen_random_uuid(),
  video_id              uuid not null references public.profile_videos(id) on delete cascade,
  provider              text not null,
  state                 text not null check (state in ('pending','passed','flagged','error')),
  labels                jsonb not null default '[]'::jsonb,
  human_review_required boolean not null default false,
  reviewed_by           uuid references auth.users(id),
  reviewed_at           timestamptz,
  human_decision        text check (human_decision in ('approve','reject')),
  created_at            timestamptz not null default now()
);
create index video_moderation_video_idx on public.video_moderation_results (video_id, created_at desc);

create table public.video_view_events (
  id         bigint generated always as identity primary key,
  video_id   uuid not null references public.profile_videos(id) on delete cascade,
  viewer_id  uuid references public.users(id) on delete set null,
  event      text not null check (event in ('play','pause','complete','unmute','error')),
  watch_ms   integer,
  network    text,
  created_at timestamptz not null default now()
);
create index video_view_events_video_idx on public.video_view_events (video_id, created_at desc);

-- ----------------------------------------------------------- AI assistant
create table public.ai_interactions (               -- metadata ledger for every AI call (no raw content)
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references public.users(id) on delete set null,
  service       text not null check (service in ('compatibility','profile_assistant','conversation_assistant',
                                                 'translation','moderation','verification_intel','video_intel')),
  provider      text not null,
  model         text,
  status        text not null check (status in ('ok','error','timeout','blocked_by_moderation','fallback_used')),
  request_hash  text,
  latency_ms    integer,
  created_at    timestamptz not null default now()
);
create index ai_interactions_user_idx on public.ai_interactions (user_id, created_at desc);

create table public.ai_conversation_sessions (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.users(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  style           text not null default 'natural' check (style in
                    ('natural','friendly','funny','thoughtful','deep','travel','hobbies','lifestyle',
                     'relationship','first_date','personality','light_romantic')),
  context_consent boolean not null default false,       -- may the assistant read recent chat context?
  language        text,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null default (now() + interval '24 hours')
);
create index ai_sessions_user_idx on public.ai_conversation_sessions (user_id, created_at desc);

create table public.ai_suggestions (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references public.ai_conversation_sessions(id) on delete cascade,
  user_id       uuid not null references public.users(id) on delete cascade,
  kind          text not null check (kind in ('icebreaker','reply','follow_up','translation','explanation','date_idea')),
  content       text not null,
  grounding     jsonb not null default '[]'::jsonb,     -- profile facts the suggestion cites (must be non-empty for icebreakers)
  provider      text not null,
  model         text,
  moderation_state text not null default 'passed' check (moderation_state in ('passed','blocked')),
  shown_at      timestamptz not null default now(),
  used_at       timestamptz,                            -- user inserted it into the composer
  edited_before_send boolean,
  sent_message_id uuid references public.messages(id) on delete set null
);
create index ai_suggestions_session_idx on public.ai_suggestions (session_id, shown_at desc);

create table public.ai_usage_records (
  id            bigint generated always as identity primary key,
  user_id       uuid references public.users(id) on delete set null,
  feature       text not null,
  provider      text not null,
  model         text,
  input_tokens  integer not null default 0,
  output_tokens integer not null default 0,
  cost_micros   bigint not null default 0,
  created_at    timestamptz not null default now()
);
create index ai_usage_user_day_idx on public.ai_usage_records (user_id, created_at desc);
create index ai_usage_created_idx on public.ai_usage_records (created_at desc);

create table public.ai_feedback (
  id            bigint generated always as identity primary key,
  suggestion_id uuid not null references public.ai_suggestions(id) on delete cascade,
  user_id       uuid not null references public.users(id) on delete cascade,
  rating        smallint not null check (rating in (-1, 1)),
  reason        text,
  created_at    timestamptz not null default now(),
  unique (suggestion_id, user_id)
);

-- ----------------------------------------------------------- admin / system
create table public.feature_flags (
  key         text primary key,
  enabled     boolean not null default false,
  rollout_pct smallint not null default 100 check (rollout_pct between 0 and 100),
  description text,
  updated_by  uuid references auth.users(id),
  updated_at  timestamptz not null default now()
);
create table public.system_config (
  key        text primary key,
  value      jsonb not null,
  updated_by uuid references auth.users(id),
  updated_at timestamptz not null default now()
);
-- Provider settings hold NO secrets. Credentials come from the server environment / secret manager.
create table public.ai_provider_settings (
  provider        text primary key,
  enabled         boolean not null default true,
  priority        smallint not null default 100,
  models          jsonb not null default '{}'::jsonb,       -- {"conversation": "model-id", ...}
  monthly_budget_micros bigint,
  updated_at      timestamptz not null default now()
);
create table public.notification_campaigns (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  audience    jsonb not null default '{}'::jsonb,
  template    jsonb not null default '{}'::jsonb,           -- i18n title/body
  status      text not null default 'draft' check (status in ('draft','scheduled','sending','sent','cancelled')),
  scheduled_at timestamptz,
  created_by  uuid references auth.users(id),
  created_at  timestamptz not null default now()
);
create table public.job_runs (
  id          bigint generated always as identity primary key,
  job_name    text not null,
  state       text not null check (state in ('running','succeeded','failed')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  detail      jsonb not null default '{}'::jsonb
);
create index job_runs_name_idx on public.job_runs (job_name, started_at desc);
