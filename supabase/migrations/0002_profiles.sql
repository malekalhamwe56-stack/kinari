-- 0002_profiles: profiles, media metadata, prompts, interests, preferences

create table public.profiles (
  user_id            uuid primary key references public.users(id) on delete cascade,
  first_name         text not null check (char_length(first_name) between 1 and 50),
  bio                text check (char_length(bio) <= 1000),
  gender             text check (gender in ('man','woman','non_binary','other')),
  city               text,
  country_code       char(2),
  approx_location    geography(Point, 4326),                 -- snapped by app.snap_point(); never exact
  languages          text[] not null default '{}',
  education          text,
  profession         text,
  lifestyle          jsonb not null default '{}'::jsonb,     -- smoking, drinking, exercise, diet ...
  -- optional sensitive fields: PRIVATE BY DEFAULT, explicit opt-in to publish
  nationality              char(2),
  nationality_visibility   public.visibility_level not null default 'private',
  height_cm                smallint check (height_cm between 100 and 250),
  height_visibility        public.visibility_level not null default 'private',
  family_plans             text check (family_plans in ('wants','does_not_want','open','has_children','prefer_not_to_say')),
  family_plans_visibility  public.visibility_level not null default 'private',
  completeness       smallint not null default 0 check (completeness between 0 and 100),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index profiles_location_gix on public.profiles using gist (approx_location);
create index profiles_gender_idx   on public.profiles (gender);
create index profiles_languages_gin on public.profiles using gin (languages);
create trigger profiles_updated before update on public.profiles for each row execute function app.set_updated_at();

create table public.profile_photos (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.users(id) on delete cascade,
  storage_path     text not null,                           -- private bucket path, served via signed URLs only
  position         smallint not null check (position between 0 and 8),
  caption          text check (char_length(caption) <= 140),
  width            integer, height integer, bytes integer,
  sha256           bytea,                                    -- exact duplicate / stolen-image detection
  phash            bigint,                                   -- perceptual hash (64-bit) for near-duplicates
  moderation_state text not null default 'pending' check (moderation_state in ('pending','approved','rejected')),
  created_at       timestamptz not null default now(),
  unique (user_id, position) deferrable initially deferred
);
create index profile_photos_user_idx   on public.profile_photos (user_id, position);
create index profile_photos_sha_idx    on public.profile_photos (sha256);
create index profile_photos_phash_idx  on public.profile_photos (phash);

-- near-duplicate lookup across accounts (hamming distance on 64-bit pHash)
create or replace function app.find_similar_photos(p_phash bigint, p_max_distance int default 6, p_exclude_user uuid default null)
returns table (photo_id uuid, user_id uuid, distance int)
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select id, user_id, bit_count((phash # p_phash)::bit(64))::int as d
    from public.profile_photos
   where phash is not null
     and (p_exclude_user is null or user_id <> p_exclude_user)
     and bit_count((phash # p_phash)::bit(64)) <= p_max_distance
   order by d limit 50
$$;

create table public.profile_prompts (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users(id) on delete cascade,
  prompt_key text not null,
  answer     text not null check (char_length(answer) between 1 and 300),
  position   smallint not null check (position between 0 and 5),
  created_at timestamptz not null default now(),
  unique (user_id, position) deferrable initially deferred
);

-- Video metadata row (processing detail lives in 0005 video_* tables)
create table public.profile_videos (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  kind           text not null default 'intro' check (kind in ('intro','profile')),
  prompt_key     text,
  caption        text check (char_length(caption) <= 200),
  visibility     public.visibility_level not null default 'everyone',
  state          text not null default 'draft'
                 check (state in ('draft','uploaded','processing','moderation','approved','rejected','removed')),
  duration_ms    integer check (duration_ms is null or duration_ms between 1000 and 60000),
  poster_path    text,
  rejection_reason text,
  published_at   timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create unique index profile_videos_one_live_idx on public.profile_videos (user_id, kind)
  where state in ('draft','uploaded','processing','moderation','approved');
create trigger profile_videos_updated before update on public.profile_videos for each row execute function app.set_updated_at();

create table public.interests (
  id       smallint generated always as identity primary key,
  slug     text not null unique,
  category text not null check (category in ('hobby','activity','entertainment','sport','travel','food','culture','intellectual','lifestyle')),
  labels   jsonb not null default '{}'::jsonb     -- {"en":"Photography","ar":"..."}
);
create table public.user_interests (
  user_id     uuid not null references public.users(id) on delete cascade,
  interest_id smallint not null references public.interests(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, interest_id)
);
create index user_interests_by_interest on public.user_interests (interest_id);

create table public.relationship_preferences (
  user_id             uuid primary key references public.users(id) on delete cascade,
  modes               public.relationship_mode[] not null default '{casual}'
                      check (cardinality(modes) between 1 and 2),
  intention           text check (intention in ('casual','dating','long_term','marriage','open')),
  marriage_timeline   text check (marriage_timeline in ('within_1y','1_to_3y','someday','unsure')),
  marriage_visibility public.visibility_level not null default 'private',
  values              text[] not null default '{}',
  desired_traits      text[] not null default '{}',
  long_term_goals     text,
  updated_at          timestamptz not null default now()
);
create trigger relationship_preferences_updated before update on public.relationship_preferences
  for each row execute function app.set_updated_at();

create table public.discovery_preferences (
  user_id               uuid primary key references public.users(id) on delete cascade,
  interested_in         text[] not null default '{}',
  min_age               smallint not null default 18 check (min_age >= 18),
  max_age               smallint not null default 60 check (max_age <= 99),
  max_distance_km       integer  not null default 50 check (max_distance_km between 1 and 20000),
  mode                  text not null default 'nearby'
                        check (mode in ('nearby','global','compatibility','serious','shared_interests')),
  languages             text[] not null default '{}',
  interest_ids          smallint[] not null default '{}',
  education             text[] not null default '{}',
  professions           text[] not null default '{}',
  intentions            text[] not null default '{}',
  verified_only         boolean not null default false,
  recently_active_only  boolean not null default false,
  updated_at            timestamptz not null default now(),
  check (min_age <= max_age)
);
create trigger discovery_preferences_updated before update on public.discovery_preferences
  for each row execute function app.set_updated_at();
