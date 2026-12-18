-- 0003_social_graph_and_messaging: swipes, matches, chat, calls, safety, social features

create table public.blocks (
  blocker_id uuid not null references public.users(id) on delete cascade,
  blocked_id uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index blocks_blocked_idx on public.blocks (blocked_id);

-- Either direction counts. SECURITY DEFINER so RLS on blocks does not leak who blocked whom.
create or replace function app.is_blocked_between(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.blocks
                  where (blocker_id = a and blocked_id = b) or (blocker_id = b and blocked_id = a))
$$;

-- ----------------------------------------------------------- swipes
create table public.likes (
  id         bigint generated always as identity primary key,
  from_user  uuid not null references public.users(id) on delete cascade,
  to_user    uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (from_user, to_user), check (from_user <> to_user)
);
create index likes_to_user_idx on public.likes (to_user, created_at desc);
create index likes_from_day_idx on public.likes (from_user, created_at desc);

create table public.super_likes (
  id         bigint generated always as identity primary key,
  from_user  uuid not null references public.users(id) on delete cascade,
  to_user    uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (from_user, to_user), check (from_user <> to_user)
);
create index super_likes_to_user_idx on public.super_likes (to_user, created_at desc);

create table public.passes (
  id         bigint generated always as identity primary key,
  from_user  uuid not null references public.users(id) on delete cascade,
  to_user    uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (from_user, to_user), check (from_user <> to_user)
);
create index passes_from_idx on public.passes (from_user, created_at desc);

create table public.matches (
  id            uuid primary key default gen_random_uuid(),
  user_a        uuid not null references public.users(id) on delete cascade,
  user_b        uuid not null references public.users(id) on delete cascade,
  created_at    timestamptz not null default now(),
  unmatched_at  timestamptz,
  unmatched_by  uuid references public.users(id) on delete set null,
  check (user_a < user_b),                       -- canonical order => duplicate prevention
  unique (user_a, user_b)
);
create index matches_user_a_idx on public.matches (user_a) where unmatched_at is null;
create index matches_user_b_idx on public.matches (user_b) where unmatched_at is null;

-- ----------------------------------------------------------- conversations
create table public.conversations (
  id         uuid primary key default gen_random_uuid(),
  match_id   uuid not null unique references public.matches(id) on delete cascade,
  kind       text not null default 'match' check (kind in ('match')),   -- other kinds need a policy review
  created_at timestamptz not null default now(),
  last_message_at timestamptz
);

create table public.conversation_members (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id         uuid not null references public.users(id) on delete cascade,
  last_read_at    timestamptz,
  muted           boolean not null default false,
  archived        boolean not null default false,
  joined_at       timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index conversation_members_user_idx on public.conversation_members (user_id);

create or replace function app.is_conversation_member(p_conv uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.conversation_members where conversation_id = p_conv and user_id = p_user)
$$;

create table public.messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id       uuid not null references public.users(id) on delete cascade,
  kind            text not null default 'text' check (kind in ('text','image','video','voice','system')),
  body            text check (char_length(body) <= 4000),
  reply_to_id     uuid references public.messages(id) on delete set null,
  client_msg_id   uuid,                                    -- idempotency key from the client
  language        text,
  edited_at       timestamptz,
  deleted_at      timestamptz,
  created_at      timestamptz not null default now(),
  body_tsv        tsvector generated always as (to_tsvector('simple', coalesce(body, ''))) stored,
  unique (conversation_id, sender_id, client_msg_id)
);
create index messages_conv_created_idx on public.messages (conversation_id, created_at desc);
create index messages_tsv_idx on public.messages using gin (body_tsv);

create table public.message_attachments (
  id           uuid primary key default gen_random_uuid(),
  message_id   uuid not null references public.messages(id) on delete cascade,
  storage_path text not null,
  mime_type    text not null,
  bytes        integer not null check (bytes > 0),
  duration_ms  integer,
  width        integer, height integer,
  scan_state   text not null default 'pending' check (scan_state in ('pending','clean','infected','rejected')),
  created_at   timestamptz not null default now()
);
create index message_attachments_msg_idx on public.message_attachments (message_id);

create table public.message_reactions (
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id    uuid not null references public.users(id) on delete cascade,
  emoji      text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

create table public.calls (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  caller_id       uuid not null references public.users(id) on delete cascade,
  callee_id       uuid not null references public.users(id) on delete cascade,
  kind            text not null check (kind in ('audio','video')),
  state           text not null default 'ringing'
                  check (state in ('ringing','accepted','declined','missed','ended','failed','cancelled')),
  provider        text not null default 'livekit',
  provider_room   text,
  created_at      timestamptz not null default now(),
  answered_at     timestamptz,
  ended_at        timestamptz,
  end_reason      text,
  check (caller_id <> callee_id)
);
create index calls_conv_idx on public.calls (conversation_id, created_at desc);
create index calls_callee_idx on public.calls (callee_id, created_at desc);

create table public.notifications (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users(id) on delete cascade,
  type         text not null,
  payload      jsonb not null default '{}'::jsonb,
  locale       text not null default 'en',
  read_at      timestamptz,
  push_sent_at timestamptz,
  created_at   timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, created_at desc);

-- ----------------------------------------------------------- trust & safety
create table public.reports (
  id               uuid primary key default gen_random_uuid(),
  reporter_id      uuid not null references public.users(id) on delete cascade,
  reported_id      uuid not null references public.users(id) on delete cascade,
  conversation_id  uuid references public.conversations(id) on delete set null,
  message_id       uuid references public.messages(id) on delete set null,
  category         text not null check (category in (
                     'fake_profile','impersonation','harassment','explicit_content','scam','romance_scam',
                     'sextortion','underage','stalking','spam','hate','violence','other')),
  details          text check (char_length(details) <= 2000),
  evidence         jsonb not null default '[]'::jsonb,       -- message snapshots captured at report time
  status           text not null default 'open' check (status in ('open','in_review','actioned','dismissed')),
  created_at       timestamptz not null default now(),
  check (reporter_id <> reported_id)
);
create index reports_status_idx on public.reports (status, created_at);
create index reports_reported_idx on public.reports (reported_id);

create table public.moderation_cases (
  id              uuid primary key default gen_random_uuid(),
  subject_user_id uuid not null references public.users(id) on delete cascade,
  source          text not null check (source in ('user_report','ai_flag','verification','video','photo','system')),
  report_id       uuid references public.reports(id) on delete set null,
  priority        smallint not null default 3 check (priority between 1 and 5),   -- 1 = most urgent
  status          text not null default 'open' check (status in ('open','in_review','escalated','resolved','appealed')),
  assigned_to     uuid references auth.users(id),
  ai_signals      jsonb not null default '{}'::jsonb,        -- ASSISTIVE only; never sole basis for a ban
  decision        text check (decision in ('no_action','warning','content_removed','suspended','banned')),
  decision_reason text,
  decided_by      uuid references auth.users(id),
  decided_at      timestamptz,
  created_at      timestamptz not null default now(),
  -- permanent ban requires a human decision-maker
  check (decision is distinct from 'banned' or (decided_by is not null))
);
create index moderation_cases_queue_idx on public.moderation_cases (status, priority, created_at);
create index moderation_cases_subject_idx on public.moderation_cases (subject_user_id);

create table public.moderation_actions (
  id         bigint generated always as identity primary key,
  case_id    uuid not null references public.moderation_cases(id) on delete cascade,
  actor_id   uuid references auth.users(id),
  action     text not null,
  note       text,
  created_at timestamptz not null default now()
);

create table public.appeals (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  case_id     uuid references public.moderation_cases(id) on delete set null,
  statement   text not null check (char_length(statement) between 10 and 4000),
  status      text not null default 'open' check (status in ('open','in_review','upheld','overturned')),
  reviewed_by uuid references auth.users(id),
  decided_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index appeals_status_idx on public.appeals (status, created_at);

-- Risk signals for fake-account / bot / scam detection (assistive, risk-based).
create table public.account_risk_signals (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.users(id) on delete cascade,
  signal     text not null,       -- reused_photo, rapid_likes, link_spam, disposable_email, scam_phrase ...
  score      smallint not null check (score between 0 and 100),
  detail     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index account_risk_signals_user_idx on public.account_risk_signals (user_id, created_at desc);

-- ----------------------------------------------------------- social features
create table public.favorites (
  user_id    uuid not null references public.users(id) on delete cascade,
  target_id  uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, target_id), check (user_id <> target_id)
);

create table public.profile_visits (
  visitor_id uuid not null references public.users(id) on delete cascade,
  visited_id uuid not null references public.users(id) on delete cascade,
  visited_at timestamptz not null default now(),
  primary key (visitor_id, visited_id)
);
create index profile_visits_visited_idx on public.profile_visits (visited_id, visited_at desc);

create table public.profile_stories (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.users(id) on delete cascade,
  kind         text not null check (kind in ('photo','video')),
  storage_path text not null,
  visibility   public.visibility_level not null default 'matches',
  state        text not null default 'pending' check (state in ('pending','approved','rejected','removed')),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null default (now() + interval '24 hours')
);
create index profile_stories_user_idx on public.profile_stories (user_id, expires_at);

create table public.interest_rooms (
  id          uuid primary key default gen_random_uuid(),
  interest_id smallint not null references public.interests(id) on delete cascade,
  slug        text not null unique,
  names       jsonb not null default '{}'::jsonb,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);
create table public.interest_room_members (
  room_id   uuid not null references public.interest_rooms(id) on delete cascade,
  user_id   uuid not null references public.users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

create table public.date_plans (
  id            uuid primary key default gen_random_uuid(),
  match_id      uuid not null references public.matches(id) on delete cascade,
  proposer_id   uuid not null references public.users(id) on delete cascade,
  activity      text not null check (char_length(activity) between 2 and 120),
  place_text    text check (char_length(place_text) <= 200),    -- free text; no exact GPS is shared
  proposed_at   timestamptz,
  preferences   jsonb not null default '{}'::jsonb,
  status        text not null default 'proposed' check (status in ('proposed','accepted','declined','cancelled','done')),
  created_at    timestamptz not null default now()
);

create table public.daily_connections (
  user_id      uuid not null references public.users(id) on delete cascade,
  day          date not null,
  candidate_id uuid not null references public.users(id) on delete cascade,
  rank         smallint not null,
  reasons      jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now(),
  primary key (user_id, day, candidate_id)
);
