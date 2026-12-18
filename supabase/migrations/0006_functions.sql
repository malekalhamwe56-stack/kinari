-- 0006_functions: transactional business logic. All server-side functions here are executable
-- by service_role only (see 0007); the API layer authenticates the caller and passes the user id.

-- ----------------------------------------------------------- auth-bound helpers for RLS policies
-- These deliberately take no "who" parameter: they always evaluate for auth.uid(), so they
-- cannot be used by one user to probe relationships between two other users.
create or replace function app.me() returns uuid language sql stable as $$ select auth.uid() $$;

create or replace function app.blocked_with(p_other uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select app.is_blocked_between(auth.uid(), p_other)
$$;

create or replace function app.in_conversation(p_conv uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.conversation_members cm where cm.conversation_id = p_conv and cm.user_id = auth.uid())
$$;

-- member AND match still active AND no block in either direction
create or replace function app.can_access_conversation(p_conv uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (
    select 1
      from public.conversation_members cm
      join public.conversations c on c.id = cm.conversation_id
      join public.matches m on m.id = c.match_id
     where cm.conversation_id = p_conv and cm.user_id = auth.uid()
       and m.unmatched_at is null
       and not exists (select 1 from public.blocks b
                        where (b.blocker_id = m.user_a and b.blocked_id = m.user_b)
                           or (b.blocker_id = m.user_b and b.blocked_id = m.user_a)))
$$;

create or replace function app.in_match(p_match uuid) returns boolean
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select exists (select 1 from public.matches m where m.id = p_match and auth.uid() in (m.user_a, m.user_b))
$$;

-- ----------------------------------------------------------- config helpers
create or replace function app.config_int(p_key text, p_default int) returns int
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select coalesce((select (value #>> '{}')::int from public.system_config where key = p_key), p_default)
$$;

create or replace function app.credit_balance(p_user uuid, p_kind text) returns int
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select coalesce(sum(delta), 0)::int from public.credit_ledger where user_id = p_user and kind = p_kind
$$;

create or replace function app.likes_used_24h(p_user uuid) returns int
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select count(*)::int from public.likes where from_user = p_user and created_at > now() - interval '24 hours'
$$;

-- ----------------------------------------------------------- swipe + transactional match creation
create or replace function app.record_swipe(p_from uuid, p_to uuid, p_action text)
returns table (matched boolean, match_id uuid, conversation_id uuid)
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_tier text; v_limit int; v_a uuid; v_b uuid; v_match uuid; v_conv uuid; v_inserted boolean;
  v_unmatched timestamptz;
begin
  if p_action not in ('like','pass','super_like') then
    raise exception 'invalid action' using errcode = '22023';
  end if;
  if p_from = p_to then raise exception 'cannot swipe on yourself' using errcode = '22023'; end if;
  if not exists (select 1 from public.users where id = p_from and status = 'active') then
    raise exception 'actor is not active' using errcode = '42501';
  end if;
  -- identical error for missing / suspended / blocked targets: do not leak block state
  if not exists (select 1 from public.users where id = p_to and status = 'active')
     or app.is_blocked_between(p_from, p_to) then
    raise exception 'target unavailable' using errcode = 'P0002';
  end if;

  v_a := least(p_from, p_to); v_b := greatest(p_from, p_to);
  perform pg_advisory_xact_lock(hashtextextended(v_a::text || v_b::text, 0));   -- serialise per pair

  if exists (select 1 from public.passes where from_user = p_from and to_user = p_to) then
    raise exception 'already swiped' using errcode = 'P0001', detail = 'ALREADY_SWIPED';
  end if;

  if p_action = 'pass' then
    if exists (select 1 from public.likes where from_user = p_from and to_user = p_to)
       or exists (select 1 from public.super_likes where from_user = p_from and to_user = p_to) then
      raise exception 'already swiped' using errcode = 'P0001', detail = 'ALREADY_SWIPED';
    end if;
    insert into public.passes (from_user, to_user) values (p_from, p_to) on conflict do nothing;
    return query select false, null::uuid, null::uuid; return;
  end if;

  -- per-user lock (always taken AFTER the pair lock => no cycles): serialises quota / credit checks so
  -- concurrent swipes to different targets cannot overspend Super Likes or exceed the daily limit
  perform pg_advisory_xact_lock(hashtextextended('swipe:' || p_from::text, 0));
  v_tier := app.current_tier(p_from);

  if p_action = 'like' then
    v_limit := case v_tier when 'free' then app.config_int('likes_per_day_free', 25)
                           else app.config_int('likes_per_day_fair_use', 500) end;
    if not exists (select 1 from public.likes where from_user = p_from and to_user = p_to)
       and app.likes_used_24h(p_from) >= v_limit then
      raise exception 'daily like limit reached' using errcode = 'P0001', detail = 'LIKE_LIMIT_REACHED';
    end if;
    insert into public.likes (from_user, to_user) values (p_from, p_to) on conflict do nothing;
  else
    if not exists (select 1 from public.super_likes where from_user = p_from and to_user = p_to) then
      if app.credit_balance(p_from, 'super_like') < 1 then
        raise exception 'no super likes left' using errcode = 'P0001', detail = 'SUPER_LIKE_BALANCE';
      end if;
      insert into public.credit_ledger (user_id, kind, delta, reason) values (p_from, 'super_like', -1, 'spend');
      insert into public.super_likes (from_user, to_user) values (p_from, p_to);
      insert into public.notifications (user_id, type, payload)
        values (p_to, 'super_like', jsonb_build_object('from_user', p_from));
    end if;
  end if;

  -- mutual?
  if exists (select 1 from public.likes where from_user = p_to and to_user = p_from)
     or exists (select 1 from public.super_likes where from_user = p_to and to_user = p_from) then
    select id, unmatched_at into v_match, v_unmatched from public.matches where user_a = v_a and user_b = v_b;
    if v_match is not null then
      -- an unmatched pair stays unmatched; an existing active match is idempotent
      if v_unmatched is not null then return query select false, null::uuid, null::uuid; return; end if;
      select c.id into v_conv from public.conversations c where c.match_id = v_match;
      return query select true, v_match, v_conv; return;
    end if;
    insert into public.matches (user_a, user_b) values (v_a, v_b) returning id into v_match;
    insert into public.conversations (match_id) values (v_match) returning id into v_conv;
    insert into public.conversation_members (conversation_id, user_id) values (v_conv, v_a), (v_conv, v_b);
    insert into public.notifications (user_id, type, payload)
      values (v_a, 'new_match', jsonb_build_object('match_id', v_match, 'conversation_id', v_conv)),
             (v_b, 'new_match', jsonb_build_object('match_id', v_match, 'conversation_id', v_conv));
    return query select true, v_match, v_conv; return;
  end if;

  return query select false, null::uuid, null::uuid;
end $$;

create or replace function app.rewind_last_pass(p_user uuid) returns uuid
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v_target uuid;
begin
  if app.current_tier(p_user) = 'free' then
    raise exception 'rewind requires premium' using errcode = 'P0001', detail = 'ENTITLEMENT_REQUIRED';
  end if;
  delete from public.passes
   where id = (select id from public.passes where from_user = p_user order by created_at desc, id desc limit 1)
  returning to_user into v_target;
  return v_target;   -- null when nothing to rewind
end $$;

create or replace function app.unmatch(p_user uuid, p_match uuid) returns boolean
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  update public.matches set unmatched_at = now(), unmatched_by = p_user
   where id = p_match and unmatched_at is null and p_user in (user_a, user_b);
  return found;
end $$;

-- ----------------------------------------------------------- discovery candidate pool
-- Returns an unranked-but-bounded pool with neutral features. Final ranking happens in the API
-- (see backend/src/discovery/ranking.ts) using ONLY activity, boosts, shared interests and
-- consented compatibility — never protected attributes.
create or replace function app.discover_candidates(p_viewer uuid, p_limit int default 200)
returns table (candidate_id uuid, distance_m double precision, shared_interests int,
               verified boolean, last_active timestamptz, boosted boolean, serious_ok boolean)
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare me record;
begin
  select dp.*, p.approx_location as loc, p.gender as my_gender, u.date_of_birth as my_dob
    into me
    from public.discovery_preferences dp
    join public.profiles p on p.user_id = dp.user_id
    join public.users u on u.id = dp.user_id
   where dp.user_id = p_viewer and u.status = 'active';
  if not found or me.my_dob is null then return; end if;

  return query
  select c.user_id,
         case when me.loc is null or c.approx_location is null then null
              else st_distance(c.approx_location, me.loc) end,
         (select count(*)::int from public.user_interests a
            join public.user_interests b on a.interest_id = b.interest_id
           where a.user_id = p_viewer and b.user_id = c.user_id),
         app.is_verified(c.user_id),
         cu.last_active_at,
         exists (select 1 from public.boosts bo where bo.user_id = c.user_id and now() between bo.starts_at and bo.ends_at),
         coalesce(crp.modes @> array['serious']::public.relationship_mode[], false)
    from public.profiles c
    join public.users cu on cu.id = c.user_id and cu.status = 'active'
    left join public.privacy_settings cps on cps.user_id = c.user_id
    left join public.discovery_preferences cdp on cdp.user_id = c.user_id
    left join public.relationship_preferences crp on crp.user_id = c.user_id
   where c.user_id <> p_viewer
     and cu.date_of_birth is not null
     and coalesce(cps.discoverable, true)
     and (cardinality(me.interested_in) = 0 or c.gender = any (me.interested_in))
     and (cdp.user_id is null or cardinality(cdp.interested_in) = 0 or me.my_gender = any (cdp.interested_in))
     and app.age_on(cu.date_of_birth) between me.min_age and me.max_age
     and app.age_on(me.my_dob) between coalesce(cdp.min_age, 18) and coalesce(cdp.max_age, 99)
     and (me.mode = 'global' or me.loc is null
          or st_dwithin(c.approx_location, me.loc, me.max_distance_km * 1000.0))
     and (not coalesce(cps.incognito, false)             -- Elite incognito: only visible to people they liked
          or exists (select 1 from public.likes l where l.from_user = c.user_id and l.to_user = p_viewer)
          or exists (select 1 from public.super_likes s where s.from_user = c.user_id and s.to_user = p_viewer))
     and not exists (select 1 from public.likes x where x.from_user = p_viewer and x.to_user = c.user_id)
     and not exists (select 1 from public.super_likes x where x.from_user = p_viewer and x.to_user = c.user_id)
     and not exists (select 1 from public.passes x where x.from_user = p_viewer and x.to_user = c.user_id)
     and not exists (select 1 from public.blocks b
                      where (b.blocker_id = p_viewer and b.blocked_id = c.user_id)
                         or (b.blocker_id = c.user_id and b.blocked_id = p_viewer))
     and not exists (select 1 from public.matches m
                      where m.user_a = least(p_viewer, c.user_id) and m.user_b = greatest(p_viewer, c.user_id))
     and (not me.verified_only or app.is_verified(c.user_id))
     and (not me.recently_active_only or cu.last_active_at > now() - interval '7 days')
     and (cardinality(me.languages) = 0 or c.languages && me.languages)
     and (cardinality(me.education) = 0 or c.education = any (me.education))
     and (cardinality(me.professions) = 0 or c.profession = any (me.professions))
     and (cardinality(me.interest_ids) = 0 or exists (
            select 1 from public.user_interests ui where ui.user_id = c.user_id and ui.interest_id = any (me.interest_ids)))
     and (cardinality(me.intentions) = 0 or crp.intention = any (me.intentions))
     and (me.mode <> 'serious' or coalesce(crp.modes @> array['serious']::public.relationship_mode[], false))
     and (me.mode <> 'shared_interests' or exists (
            select 1 from public.user_interests a join public.user_interests b on a.interest_id = b.interest_id
             where a.user_id = p_viewer and b.user_id = c.user_id))
   order by 6 desc, cu.last_active_at desc nulls last
   limit least(p_limit, 500);
end $$;

-- ----------------------------------------------------------- privacy-masked profile card
create or replace function app.vis_ok(p_vis public.visibility_level, p_self boolean, p_match boolean)
returns boolean language sql immutable as $$
  select p_self or p_vis = 'everyone' or (p_vis = 'matches' and p_match)
$$;

create or replace function app.get_profile_card(p_viewer uuid, p_target uuid) returns jsonb
language plpgsql stable security definer set search_path = public, extensions, pg_temp as $$
declare
  p public.profiles; u public.users; ps public.privacy_settings; rp public.relationship_preferences;
  v_self boolean := (p_viewer = p_target);
  v_match boolean; v_dist double precision; v_card jsonb; v_my_loc geography;
begin
  select * into p from public.profiles where user_id = p_target;
  if not found then return null; end if;
  select * into u from public.users where id = p_target;
  select * into ps from public.privacy_settings where user_id = p_target;
  select * into rp from public.relationship_preferences where user_id = p_target;

  if not v_self then
    if u.status <> 'active' or app.is_blocked_between(p_viewer, p_target) then return null; end if;
  end if;
  v_match := exists (select 1 from public.matches m
                      where m.unmatched_at is null
                        and m.user_a = least(p_viewer, p_target) and m.user_b = greatest(p_viewer, p_target));
  if not v_self and not v_match and not coalesce(ps.discoverable, true) then return null; end if;

  v_card := jsonb_build_object(
    'user_id', p.user_id, 'first_name', p.first_name, 'bio', p.bio, 'city', p.city,
    'languages', to_jsonb(p.languages), 'education', p.education, 'profession', p.profession,
    'lifestyle', p.lifestyle, 'verified', app.is_verified(p_target),
    'is_match', v_match,
    'interests', (select coalesce(jsonb_agg(i.slug order by i.slug), '[]'::jsonb)
                    from public.user_interests ui join public.interests i on i.id = ui.interest_id
                   where ui.user_id = p_target),
    'prompts', (select coalesce(jsonb_agg(jsonb_build_object('key', pp.prompt_key, 'answer', pp.answer) order by pp.position), '[]'::jsonb)
                  from public.profile_prompts pp where pp.user_id = p_target),
    'photos', (select coalesce(jsonb_agg(jsonb_build_object('id', ph.id, 'path', ph.storage_path,
                                                            'caption', ph.caption, 'position', ph.position) order by ph.position), '[]'::jsonb)
                 from public.profile_photos ph
                where ph.user_id = p_target and (v_self or ph.moderation_state = 'approved')),
    'video', (select jsonb_build_object('id', v.id, 'caption', v.caption, 'duration_ms', v.duration_ms, 'state', v.state)
                from public.profile_videos v
               where v.user_id = p_target and v.kind = 'intro'
                 and ((v_self and v.state <> 'removed')
                      or (v.state = 'approved' and app.vis_ok(v.visibility, false, v_match)))
               limit 1)
  );

  if v_self or coalesce(ps.show_age, true) then
    v_card := v_card || jsonb_build_object('age', app.age_on(u.date_of_birth));
  end if;
  if not v_self and coalesce(ps.show_distance, true) then
    select approx_location into v_my_loc from public.profiles where user_id = p_viewer;
    if v_my_loc is not null and p.approx_location is not null then
      v_dist := st_distance(v_my_loc, p.approx_location);
      v_card := v_card || jsonb_build_object('distance_km', app.distance_bucket_km(v_dist));
    end if;
  end if;
  if v_self or (coalesce(ps.show_online_status, false) and u.last_active_at > now() - interval '5 minutes') then
    v_card := v_card || jsonb_build_object('online', coalesce(u.last_active_at > now() - interval '5 minutes', false));
  end if;
  -- optional sensitive fields: only when the owner explicitly chose a visibility that includes this viewer
  if p.nationality is not null and app.vis_ok(p.nationality_visibility, v_self, v_match) then
    v_card := v_card || jsonb_build_object('nationality', p.nationality);
  end if;
  if p.height_cm is not null and app.vis_ok(p.height_visibility, v_self, v_match) then
    v_card := v_card || jsonb_build_object('height_cm', p.height_cm);
  end if;
  if p.family_plans is not null and app.vis_ok(p.family_plans_visibility, v_self, v_match) then
    v_card := v_card || jsonb_build_object('family_plans', p.family_plans);
  end if;
  if rp.user_id is not null then
    v_card := v_card || jsonb_build_object('relationship', jsonb_build_object(
        'modes', to_jsonb(rp.modes), 'intention', rp.intention,
        'values', to_jsonb(rp.values), 'desired_traits', to_jsonb(rp.desired_traits)));
    if rp.marriage_timeline is not null and app.vis_ok(rp.marriage_visibility, v_self, v_match) then
      v_card := jsonb_set(v_card, '{relationship,marriage_timeline}', to_jsonb(rp.marriage_timeline));
    end if;
  end if;
  return v_card;
end $$;

-- ----------------------------------------------------------- verification (server-confirmed only)
create or replace function app.apply_verification_result(
  p_provider text, p_event_id text, p_session uuid, p_signature_valid boolean,
  p_outcome text,                     -- 'verified' | 'failed' | 'review_required'
  p_payload jsonb default '{}'::jsonb, p_face_match numeric default null,
  p_liveness boolean default null, p_failure_codes text[] default '{}',
  p_doc_country char default null, p_doc_type text default null,
  p_doc_expires date default null, p_age_confirmed boolean default null)
returns text language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare s public.verification_sessions; v_event bigint; v_user uuid; v_state text;
begin
  -- 1. record event exactly once (anti-replay). A duplicate event id is a no-op.
  insert into public.verification_provider_events (provider, event_id, session_id, signature_valid, payload)
  values (p_provider, p_event_id, (select id from public.verification_sessions where id = p_session), p_signature_valid, coalesce(p_payload, '{}'::jsonb))
  on conflict (provider, event_id) do nothing returning id into v_event;
  if v_event is null then return 'replay'; end if;

  select * into s from public.verification_sessions where id = p_session for update;
  if not found then return 'unknown_session'; end if;
  v_user := s.user_id;

  if not p_signature_valid then
    insert into public.verification_audit_logs (user_id, actor_kind, event, detail)
    values (v_user, 'provider', 'signature_rejected', jsonb_build_object('event_id', p_event_id));
    return 'rejected_signature';
  end if;
  if s.consumed_at is not null then return 'session_already_consumed'; end if;
  if s.expires_at < now() then
    update public.verification_sessions set state = 'expired' where id = s.id;
    return 'session_expired';
  end if;
  if p_outcome not in ('verified','failed','review_required') then return 'invalid_outcome'; end if;
  -- biometric / document processing requires explicit, recorded consent
  if p_outcome = 'verified' and not (
       (s.kind = 'selfie'   and app.has_consent(v_user, 'biometric_verification')) or
       (s.kind = 'identity' and app.has_consent(v_user, 'identity_document_processing'))) then
    return 'consent_missing';
  end if;

  v_state := p_outcome;
  update public.verification_sessions
     set state = case p_outcome when 'verified' then 'completed' when 'failed' then 'failed' else 'review_required' end,
         consumed_at = now()
   where id = s.id;

  if s.kind = 'selfie' then
    insert into public.profile_verifications (user_id, session_id, method, state, liveness_passed, face_match_score, failure_codes, decided_at)
    values (v_user, s.id, 'selfie_liveness', v_state, p_liveness, p_face_match, coalesce(p_failure_codes, '{}'), now());
  else
    insert into public.identity_verifications (user_id, session_id, state, document_country, document_type,
                                               document_expires_on, age_confirmed, fraud_signals, decided_at)
    values (v_user, s.id, v_state, p_doc_country, p_doc_type, p_doc_expires, p_age_confirmed, coalesce(p_failure_codes, '{}'), now());
    if p_outcome = 'verified' and p_age_confirmed then
      update public.users set age_verified_at = now() where id = v_user;
    end if;
  end if;

  insert into public.verification_status (user_id, state, verified_at, expires_at, last_session_id)
  values (v_user, v_state, case when v_state = 'verified' then now() end,
          case when v_state = 'verified' then now() + interval '2 years' end, s.id)
  on conflict (user_id) do update
     set state = case
           -- a failed re-check must not silently strip an existing valid badge; it needs review instead
           when excluded.state = 'failed' and public.verification_status.state = 'verified' then 'review_required'
           else excluded.state end,
         verified_at = case when excluded.state = 'verified' then now() else public.verification_status.verified_at end,
         expires_at  = case when excluded.state = 'verified' then now() + interval '2 years' else public.verification_status.expires_at end,
         last_session_id = excluded.last_session_id;

  insert into public.verification_audit_logs (user_id, actor_kind, event, detail)
  values (v_user, 'provider', 'result_applied', jsonb_build_object('kind', s.kind, 'outcome', p_outcome, 'event_id', p_event_id));

  if p_outcome = 'review_required' then
    insert into public.moderation_cases (subject_user_id, source, priority, ai_signals)
    values (v_user, 'verification', 2, jsonb_build_object('codes', p_failure_codes));
  end if;
  return p_outcome;
end $$;

-- ----------------------------------------------------------- Apple IAP state (transactional + idempotent)
create or replace function app.apply_subscription_state(
  p_user uuid, p_tier text, p_product text, p_period text, p_orig_tx text, p_tx text, p_env text,
  p_status text, p_is_trial boolean, p_auto_renew boolean, p_purchased timestamptz, p_expires timestamptz,
  p_amount_micros bigint default null, p_currency text default null)
returns text language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v_sub uuid; v_owner uuid; v_ends timestamptz;
begin
  select user_id into v_owner from public.subscriptions where apple_original_transaction_id = p_orig_tx;
  if v_owner is not null and v_owner <> p_user then
    raise exception 'subscription belongs to another account' using errcode = '42501';
  end if;

  insert into public.subscriptions (user_id, tier, product_id, billing_period, apple_original_transaction_id,
        latest_transaction_id, environment, status, is_trial, auto_renew, purchased_at, expires_at)
  values (p_user, p_tier, p_product, p_period, p_orig_tx, p_tx, p_env, p_status, p_is_trial, p_auto_renew, p_purchased, p_expires)
  on conflict (apple_original_transaction_id) do update
     set tier = excluded.tier, product_id = excluded.product_id, billing_period = excluded.billing_period,
         latest_transaction_id = excluded.latest_transaction_id,
         status = excluded.status, is_trial = excluded.is_trial, auto_renew = excluded.auto_renew,
         expires_at = excluded.expires_at, last_verified_at = now()
  returning id into v_sub;

  insert into public.payments (user_id, subscription_id, kind, apple_transaction_id, product_id, amount_micros, currency, state)
  values (p_user, v_sub, 'subscription', p_tx, p_product, p_amount_micros, p_currency,
          case p_status when 'refunded' then 'refunded' when 'revoked' then 'revoked' else 'paid' end)
  on conflict (apple_transaction_id) do update
     set state = case p_status when 'refunded' then 'refunded' when 'revoked' then 'revoked' else public.payments.state end;

  if p_status in ('active','in_grace') then
    v_ends := case when p_status = 'in_grace' then p_expires + interval '16 days' else p_expires end;
    update public.subscription_entitlements set entitlement = p_tier, ends_at = v_ends
     where subscription_id = v_sub and revoked_at is null;
    if not found then
      insert into public.subscription_entitlements (user_id, entitlement, source, subscription_id, starts_at, ends_at)
      values (p_user, p_tier, 'apple', v_sub, least(p_purchased, now()), v_ends);
    end if;
  else   -- expired / billing_retry / revoked / refunded
    update public.subscription_entitlements set revoked_at = now()
     where subscription_id = v_sub and revoked_at is null;
  end if;
  return app.current_tier(p_user);
end $$;

create or replace function app.apply_consumable_purchase(
  p_user uuid, p_kind text, p_product text, p_tx text, p_qty int,
  p_amount_micros bigint default null, p_currency text default null)
returns boolean language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v_pay uuid;
begin
  insert into public.payments (user_id, kind, apple_transaction_id, product_id, amount_micros, currency)
  values (p_user, case p_kind when 'super_like' then 'super_likes' else 'boost' end, p_tx, p_product, p_amount_micros, p_currency)
  on conflict (apple_transaction_id) do nothing returning id into v_pay;
  if v_pay is null then return false; end if;      -- already credited: idempotent
  insert into public.credit_ledger (user_id, kind, delta, reason, payment_id) values (p_user, p_kind, p_qty, 'purchase', v_pay);
  return true;
end $$;

create or replace function app.activate_boost(p_user uuid, p_minutes int default 30) returns timestamptz
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v_end timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('swipe:' || p_user::text, 0));
  if exists (select 1 from public.boosts where user_id = p_user and now() between starts_at and ends_at) then
    raise exception 'boost already active' using errcode = 'P0001', detail = 'BOOST_ACTIVE';
  end if;
  if app.credit_balance(p_user, 'boost') < 1 then
    raise exception 'no boosts left' using errcode = 'P0001', detail = 'BOOST_BALANCE';
  end if;
  insert into public.credit_ledger (user_id, kind, delta, reason) values (p_user, 'boost', -1, 'spend');
  insert into public.boosts (user_id, source, ends_at) values (p_user, 'purchase', now() + make_interval(mins => p_minutes))
  returning ends_at into v_end;
  return v_end;
end $$;

-- ----------------------------------------------------------- privacy: export, derived-data deletion, retention
create or replace function app.delete_derived_data(p_user uuid, p_include_assessments boolean default false) returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare n_c int; n_r int; n_ai int; n_d int; n_pa int := 0;
begin
  delete from public.compatibility_results where user_a = p_user or user_b = p_user;  get diagnostics n_c = row_count;
  delete from public.recommendation_history where user_id = p_user or candidate_id = p_user; get diagnostics n_r = row_count;
  delete from public.user_weight_profiles where user_id = p_user;
  delete from public.ai_conversation_sessions where user_id = p_user;                  get diagnostics n_ai = row_count;
  delete from public.ai_interactions where user_id = p_user;
  delete from public.daily_connections where user_id = p_user or candidate_id = p_user; get diagnostics n_d = row_count;
  if p_include_assessments then
    delete from public.personality_assessments where user_id = p_user; get diagnostics n_pa = row_count;
  end if;
  return jsonb_build_object('compatibility_results', n_c, 'recommendations', n_r, 'ai_sessions', n_ai,
                            'daily_connections', n_d, 'assessments', n_pa);
end $$;

create or replace function app.export_user_data(p_user uuid) returns jsonb
language sql stable security definer set search_path = public, extensions, pg_temp as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'exported_at', now(),
    'account', (select to_jsonb(u) - 'onboarding_state' from public.users u where u.id = p_user),
    'profile', (select to_jsonb(p) - 'approx_location' || jsonb_build_object('approx_location_wkt', st_astext(p.approx_location::geometry))
                  from public.profiles p where p.user_id = p_user),
    'privacy_settings', (select to_jsonb(x) from public.privacy_settings x where x.user_id = p_user),
    'relationship_preferences', (select to_jsonb(x) from public.relationship_preferences x where x.user_id = p_user),
    'discovery_preferences', (select to_jsonb(x) from public.discovery_preferences x where x.user_id = p_user),
    'interests', (select coalesce(jsonb_agg(i.slug), '[]') from public.user_interests ui join public.interests i on i.id = ui.interest_id where ui.user_id = p_user),
    'photos', (select coalesce(jsonb_agg(to_jsonb(x) - 'sha256' - 'phash'), '[]') from public.profile_photos x where x.user_id = p_user),
    'prompts', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.profile_prompts x where x.user_id = p_user),
    'likes_sent', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.likes x where x.from_user = p_user),
    'passes', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.passes x where x.from_user = p_user),
    'blocks', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.blocks x where x.blocker_id = p_user),
    'matches', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.matches x where p_user in (x.user_a, x.user_b)),
    'messages_sent', (select coalesce(jsonb_agg(to_jsonb(x) - 'body_tsv'), '[]') from public.messages x where x.sender_id = p_user),
    'consents', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.user_consents x where x.user_id = p_user),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.subscriptions x where x.user_id = p_user),
    'payments', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.payments x where x.user_id = p_user),
    'verification_status', (select to_jsonb(x) from public.verification_status x where x.user_id = p_user),
    'compatibility_feedback', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.compatibility_feedback x where x.user_id = p_user),
    'reports_filed', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from public.reports x where x.reporter_id = p_user)
  ))
$$;

create or replace function app.purge_expired_data() returns jsonb
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare n_story int; n_idv int; n_views int; n_ai int; n_notif int; n_sess int; n_users int; ids uuid[];
begin
  delete from public.profile_stories where expires_at < now();                          get diagnostics n_story = row_count;
  delete from public.identity_verifications where retention_delete_at < now();          get diagnostics n_idv = row_count;
  delete from public.video_view_events where created_at < now() - interval '90 days';   get diagnostics n_views = row_count;
  delete from public.ai_conversation_sessions where expires_at < now() - interval '7 days'; get diagnostics n_ai = row_count;
  delete from public.notifications where created_at < now() - interval '90 days';       get diagnostics n_notif = row_count;
  delete from public.user_sessions where revoked_at < now() - interval '30 days';       get diagnostics n_sess = row_count;
  delete from public.apple_notification_events where received_at < now() - interval '400 days';
  delete from public.verification_provider_events where received_at < now() - interval '180 days';
  -- accounts whose 30-day deletion grace period has elapsed are erased (cascades everywhere)
  select coalesce(array_agg(id), '{}') into ids from public.users
   where deletion_requested_at is not null and deletion_requested_at < now() - interval '30 days';
  delete from auth.users where id = any (ids);                                          n_users := coalesce(cardinality(ids), 0);
  return jsonb_build_object('stories', n_story, 'identity_verifications', n_idv, 'video_views', n_views,
                            'ai_sessions', n_ai, 'notifications', n_notif, 'sessions', n_sess, 'accounts_erased', n_users);
end $$;

create or replace function app.request_account_deletion(p_user uuid) returns void
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  update public.users set deletion_requested_at = now(), status = 'deleted', status_reason = 'user_requested'
   where id = p_user and status <> 'deleted';
  update public.privacy_settings set discoverable = false where user_id = p_user;
  update public.user_sessions set revoked_at = now() where user_id = p_user and revoked_at is null;
  perform app.write_audit(p_user, 'user', 'account_deletion_requested', 'user', p_user::text);
end $$;
