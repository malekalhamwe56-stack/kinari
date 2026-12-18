-- 0007_rls_and_grants: triggers, Row Level Security, least-privilege grants.
-- Principle: clients (role "authenticated") may only touch their own rows. Everything that
-- involves another user (discovery, likes, profiles of others, incoming likes, entitlement
-- gated data, verification, media signing, AI) goes through the API using service_role.

-- ----------------------------------------------------------- new-user bootstrap
create or replace function app.handle_new_user() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  insert into public.users (id) values (new.id) on conflict do nothing;
  insert into public.privacy_settings (user_id) values (new.id) on conflict do nothing;
  insert into public.verification_status (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function app.handle_new_user();

-- ----------------------------------------------------------- guards
create or replace function app.users_guard() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  -- date of birth is write-once from the client's perspective; changes after age verification are staff-only
  if old.date_of_birth is not null and new.date_of_birth is distinct from old.date_of_birth
     and (old.age_verified_at is not null or auth.role() = 'authenticated') then
    raise exception 'date of birth cannot be changed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger users_guard before update on public.users for each row execute function app.users_guard();

create or replace function app.privacy_settings_guard() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  if new.incognito and not old.incognito and app.current_tier(new.user_id) <> 'elite' then
    raise exception 'incognito requires the Elite plan' using errcode = 'P0001', detail = 'ENTITLEMENT_REQUIRED';
  end if;
  return new;
end $$;
create trigger privacy_settings_guard before update on public.privacy_settings
  for each row execute function app.privacy_settings_guard();

create or replace function app.messages_before_insert() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  -- holds for service_role too: sender must be a member of an active, unblocked conversation
  if not exists (
       select 1 from public.conversation_members cm
         join public.conversations c on c.id = cm.conversation_id
         join public.matches m on m.id = c.match_id
        where cm.conversation_id = new.conversation_id and cm.user_id = new.sender_id
          and m.unmatched_at is null
          and not app.is_blocked_between(m.user_a, m.user_b)) then
    raise exception 'cannot post to this conversation' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger messages_before_insert before insert on public.messages
  for each row execute function app.messages_before_insert();

create or replace function app.messages_after_insert() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  update public.conversations set last_message_at = new.created_at where id = new.conversation_id;
  return new;
end $$;
create trigger messages_after_insert after insert on public.messages
  for each row execute function app.messages_after_insert();

create or replace function app.messages_guard() returns trigger
language plpgsql set search_path = public, extensions, pg_temp as $$
begin
  if new.id is distinct from old.id or new.conversation_id is distinct from old.conversation_id
     or new.sender_id is distinct from old.sender_id or new.created_at is distinct from old.created_at
     or new.kind is distinct from old.kind or new.reply_to_id is distinct from old.reply_to_id then
    raise exception 'immutable message fields' using errcode = '42501';
  end if;
  if old.deleted_at is not null then raise exception 'message already deleted' using errcode = '42501'; end if;
  if new.deleted_at is not null and old.deleted_at is null then
    new.body := null;                                    -- deletion redacts content
  elsif new.body is distinct from old.body then
    if now() - old.created_at > interval '15 minutes' then
      raise exception 'edit window elapsed' using errcode = 'P0001', detail = 'EDIT_WINDOW_ELAPSED';
    end if;
    new.edited_at := now();
  end if;
  return new;
end $$;
create trigger messages_guard before update on public.messages for each row execute function app.messages_guard();

-- ----------------------------------------------------------- enable RLS everywhere
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t.tablename);
    execute format('alter table public.%I force row level security', t.tablename);
  end loop;
end $$;

-- ----------------------------------------------------------- base grants (deny by default)
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
-- (extension functions live in schema public/extensions and must keep their default PUBLIC execute)
grant  all on all tables    in schema public to service_role;
grant  all on all sequences in schema public to service_role;

revoke execute on all functions in schema app from public, anon, authenticated;
grant  execute on all functions in schema app to service_role;
-- pure helpers + RLS predicates that evaluate strictly for auth.uid()
grant execute on function app.age_on(date, date), app.vis_ok(public.visibility_level, boolean, boolean),
      app.distance_bucket_km(double precision), app.me(), app.blocked_with(uuid), app.in_conversation(uuid),
      app.can_access_conversation(uuid), app.in_match(uuid), app.has_staff_role(public.staff_role[]) to authenticated;

alter default privileges in schema app revoke execute on functions from public;

-- ----------------------------------------------------------- reference data (read-only to clients)
grant select on public.interests, public.personality_questions, public.jurisdiction_rules,
                public.interest_rooms, public.feature_flags to authenticated;
create policy ref_read on public.interests            for select to authenticated using (true);
create policy ref_read on public.personality_questions for select to authenticated using (active);
create policy ref_read on public.jurisdiction_rules   for select to authenticated using (true);
create policy ref_read on public.interest_rooms       for select to authenticated using (is_active);
create policy ref_read on public.feature_flags        for select to authenticated using (true);

-- ----------------------------------------------------------- account / identity
grant select on public.users to authenticated;
grant update (preferred_language, country_code, date_of_birth, onboarding_step, onboarding_state) on public.users to authenticated;
create policy users_self_select on public.users for select to authenticated using (id = (select auth.uid()));
create policy users_self_update on public.users for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

grant select on public.user_sessions to authenticated;
create policy sessions_self on public.user_sessions for select to authenticated using (user_id = (select auth.uid()));

grant select on public.user_consents to authenticated;
grant insert (user_id, consent_type, granted, policy_version, source, jurisdiction) on public.user_consents to authenticated;
create policy consents_select on public.user_consents for select to authenticated using (user_id = (select auth.uid()));
create policy consents_insert on public.user_consents for insert to authenticated with check (user_id = (select auth.uid()));

grant select on public.privacy_settings to authenticated;
grant update (show_age, show_distance, show_online_status, discoverable, incognito, send_read_receipts,
              show_typing_indicator, record_profile_visits, analytics_opt_in) on public.privacy_settings to authenticated;
create policy privacy_self_select on public.privacy_settings for select to authenticated using (user_id = (select auth.uid()));
create policy privacy_self_update on public.privacy_settings for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ----------------------------------------------------------- profiles (own data only)
-- approx_location is NOT client-writable: the API snaps coordinates server-side (app.snap_point).
grant select on public.profiles to authenticated;
grant insert (user_id, first_name, bio, gender, city, country_code, languages, education, profession, lifestyle,
              nationality, nationality_visibility, height_cm, height_visibility, family_plans, family_plans_visibility)
      on public.profiles to authenticated;
grant update (first_name, bio, gender, city, country_code, languages, education, profession, lifestyle,
              nationality, nationality_visibility, height_cm, height_visibility, family_plans, family_plans_visibility)
      on public.profiles to authenticated;
grant delete on public.profiles to authenticated;
create policy profiles_self_select on public.profiles for select to authenticated using (user_id = (select auth.uid()));
create policy profiles_self_insert on public.profiles for insert to authenticated with check (user_id = (select auth.uid()));
create policy profiles_self_update on public.profiles for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy profiles_self_delete on public.profiles for delete to authenticated using (user_id = (select auth.uid()));

grant select on public.profile_photos to authenticated;
grant update (caption, position) on public.profile_photos to authenticated;
grant delete on public.profile_photos to authenticated;
create policy photos_self_select on public.profile_photos for select to authenticated using (user_id = (select auth.uid()));
create policy photos_self_update on public.profile_photos for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy photos_self_delete on public.profile_photos for delete to authenticated using (user_id = (select auth.uid()));

grant select, delete on public.profile_prompts to authenticated;
grant insert (user_id, prompt_key, answer, position), update (prompt_key, answer, position) on public.profile_prompts to authenticated;
create policy prompts_self on public.profile_prompts for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, delete on public.user_interests to authenticated;
create policy user_interests_self on public.user_interests for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update on public.relationship_preferences to authenticated;
create policy relpref_self on public.relationship_preferences for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update on public.discovery_preferences to authenticated;
create policy discpref_self on public.discovery_preferences for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select on public.profile_videos to authenticated;
grant update (caption, visibility) on public.profile_videos to authenticated;      -- state machine is server-only
create policy videos_self_select on public.profile_videos for select to authenticated using (user_id = (select auth.uid()));
create policy videos_self_update on public.profile_videos for update to authenticated
  using (user_id = (select auth.uid()) and state <> 'removed') with check (user_id = (select auth.uid()));

grant select on public.video_assets to authenticated;
create policy video_assets_self on public.video_assets for select to authenticated using (owner_id = (select auth.uid()));

-- ----------------------------------------------------------- swipes: clients can only read their OUTGOING history
-- Incoming likes are a Premium feature and are served by the API after an entitlement check.
grant select on public.likes, public.super_likes, public.passes to authenticated;
create policy likes_out on public.likes       for select to authenticated using (from_user = (select auth.uid()));
create policy slikes_out on public.super_likes for select to authenticated using (from_user = (select auth.uid()));
create policy passes_out on public.passes     for select to authenticated using (from_user = (select auth.uid()));

grant select on public.matches to authenticated;
create policy matches_member on public.matches for select to authenticated
  using ((select auth.uid()) in (user_a, user_b) and unmatched_at is null and not app.blocked_with(case when user_a = (select auth.uid()) then user_b else user_a end));

-- ----------------------------------------------------------- conversations & messages
grant select on public.conversations to authenticated;
create policy conv_member on public.conversations for select to authenticated using (app.can_access_conversation(id));

grant select on public.conversation_members to authenticated;
grant update (last_read_at, muted, archived) on public.conversation_members to authenticated;
create policy cm_select on public.conversation_members for select to authenticated using (app.can_access_conversation(conversation_id));
create policy cm_update on public.conversation_members for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select on public.messages to authenticated;
grant insert (conversation_id, kind, body, reply_to_id, client_msg_id, language, sender_id) on public.messages to authenticated;
grant update (body, deleted_at) on public.messages to authenticated;
create policy msg_select on public.messages for select to authenticated using (app.can_access_conversation(conversation_id));
create policy msg_insert on public.messages for insert to authenticated
  with check (sender_id = (select auth.uid()) and app.can_access_conversation(conversation_id));
create policy msg_update on public.messages for update to authenticated
  using (sender_id = (select auth.uid()) and app.can_access_conversation(conversation_id))
  with check (sender_id = (select auth.uid()));

grant select on public.message_attachments to authenticated;
create policy att_select on public.message_attachments for select to authenticated
  using (exists (select 1 from public.messages m
                  where m.id = message_id and app.can_access_conversation(m.conversation_id)
                    and (scan_state = 'clean' or m.sender_id = (select auth.uid()))));

grant select, insert, delete on public.message_reactions to authenticated;
create policy react_select on public.message_reactions for select to authenticated
  using (exists (select 1 from public.messages m where m.id = message_id and app.can_access_conversation(m.conversation_id)));
create policy react_insert on public.message_reactions for insert to authenticated
  with check (user_id = (select auth.uid())
              and exists (select 1 from public.messages m where m.id = message_id and app.can_access_conversation(m.conversation_id)));
create policy react_delete on public.message_reactions for delete to authenticated using (user_id = (select auth.uid()));

grant select on public.calls to authenticated;
create policy calls_party on public.calls for select to authenticated
  using ((select auth.uid()) in (caller_id, callee_id));

grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
create policy notif_self_select on public.notifications for select to authenticated using (user_id = (select auth.uid()));
create policy notif_self_update on public.notifications for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ----------------------------------------------------------- safety
grant select, insert, delete on public.blocks to authenticated;
create policy blocks_self on public.blocks for all to authenticated
  using (blocker_id = (select auth.uid())) with check (blocker_id = (select auth.uid()));

grant select on public.reports to authenticated;
grant insert (reporter_id, reported_id, conversation_id, message_id, category, details) on public.reports to authenticated;
create policy reports_insert on public.reports for insert to authenticated with check (reporter_id = (select auth.uid()));
create policy reports_own on public.reports for select to authenticated using (reporter_id = (select auth.uid()));
create policy reports_staff on public.reports for select to authenticated
  using (app.has_staff_role(array['moderator','administrator','support_agent']::public.staff_role[]));

grant select on public.moderation_cases, public.moderation_actions to authenticated;
create policy cases_staff on public.moderation_cases for select to authenticated
  using (app.has_staff_role(array['moderator','administrator']::public.staff_role[]));
create policy actions_staff on public.moderation_actions for select to authenticated
  using (app.has_staff_role(array['moderator','administrator']::public.staff_role[]));

grant select on public.appeals to authenticated;
grant insert (user_id, case_id, statement) on public.appeals to authenticated;
create policy appeals_insert on public.appeals for insert to authenticated with check (user_id = (select auth.uid()));
create policy appeals_own on public.appeals for select to authenticated using (user_id = (select auth.uid()));
create policy appeals_staff on public.appeals for select to authenticated
  using (app.has_staff_role(array['moderator','administrator','support_agent']::public.staff_role[]));

-- ----------------------------------------------------------- social extras
grant select, insert, delete on public.favorites to authenticated;
create policy favorites_self on public.favorites for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select on public.profile_visits to authenticated;                 -- own browsing history only
create policy visits_own on public.profile_visits for select to authenticated using (visitor_id = (select auth.uid()));

grant select, delete on public.profile_stories to authenticated;
create policy stories_own on public.profile_stories for select to authenticated using (user_id = (select auth.uid()));
create policy stories_own_del on public.profile_stories for delete to authenticated using (user_id = (select auth.uid()));

grant select, insert, delete on public.interest_room_members to authenticated;
create policy room_members_self on public.interest_room_members for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update on public.date_plans to authenticated;
create policy dates_select on public.date_plans for select to authenticated using (app.in_match(match_id));
create policy dates_insert on public.date_plans for insert to authenticated
  with check (proposer_id = (select auth.uid()) and app.in_match(match_id));
create policy dates_update on public.date_plans for update to authenticated
  using (app.in_match(match_id)) with check (app.in_match(match_id));

grant select on public.daily_connections to authenticated;
create policy daily_own on public.daily_connections for select to authenticated using (user_id = (select auth.uid()));

-- ----------------------------------------------------------- money (read-only to owner)
grant select on public.subscriptions, public.subscription_entitlements, public.payments,
                public.credit_ledger, public.boosts to authenticated;
create policy subs_own  on public.subscriptions             for select to authenticated using (user_id = (select auth.uid()));
create policy ents_own  on public.subscription_entitlements for select to authenticated using (user_id = (select auth.uid()));
create policy pays_own  on public.payments                  for select to authenticated using (user_id = (select auth.uid()));
create policy ledger_own on public.credit_ledger            for select to authenticated using (user_id = (select auth.uid()));
create policy boosts_own on public.boosts                   for select to authenticated using (user_id = (select auth.uid()));

-- ----------------------------------------------------------- verification (owner sees OUTCOME only)
grant select on public.verification_sessions, public.verification_status, public.profile_verifications,
                public.identity_verifications to authenticated;
create policy vsess_own   on public.verification_sessions  for select to authenticated using (user_id = (select auth.uid()));
create policy vstatus_own on public.verification_status    for select to authenticated using (user_id = (select auth.uid()));
create policy pverif_own  on public.profile_verifications  for select to authenticated using (user_id = (select auth.uid()));
create policy iverif_own  on public.identity_verifications for select to authenticated using (user_id = (select auth.uid()));
grant select on public.verification_appeals to authenticated;
grant insert (user_id, session_id, statement) on public.verification_appeals to authenticated;
create policy vappeal_insert on public.verification_appeals for insert to authenticated with check (user_id = (select auth.uid()));
create policy vappeal_own    on public.verification_appeals for select to authenticated using (user_id = (select auth.uid()));
-- verification_provider_events, verification_audit_logs, account_risk_signals: no client access at all.

-- ----------------------------------------------------------- AI + compatibility
grant select, insert, update on public.personality_assessments to authenticated;
create policy pa_own on public.personality_assessments for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, update, delete on public.personality_answers to authenticated;
create policy pans_own on public.personality_answers for all to authenticated
  using (exists (select 1 from public.personality_assessments a where a.id = assessment_id and a.user_id = (select auth.uid())))
  with check (exists (select 1 from public.personality_assessments a where a.id = assessment_id and a.user_id = (select auth.uid())));

grant select on public.compatibility_results, public.compatibility_factors, public.recommendation_history,
                public.user_weight_profiles to authenticated;
create policy compat_party on public.compatibility_results for select to authenticated
  using ((select auth.uid()) in (user_a, user_b));
create policy compat_factor_party on public.compatibility_factors for select to authenticated
  using (exists (select 1 from public.compatibility_results r where r.id = result_id and (select auth.uid()) in (r.user_a, r.user_b)));
create policy rec_own on public.recommendation_history for select to authenticated using (user_id = (select auth.uid()));
create policy weights_own on public.user_weight_profiles for select to authenticated using (user_id = (select auth.uid()));
grant select on public.compatibility_feedback to authenticated;
grant insert (user_id, result_id, rating, reason) on public.compatibility_feedback to authenticated;
create policy cfb_own_select on public.compatibility_feedback for select to authenticated using (user_id = (select auth.uid()));
create policy cfb_own_insert on public.compatibility_feedback for insert to authenticated
  with check (user_id = (select auth.uid())
              and exists (select 1 from public.compatibility_results r where r.id = result_id and (select auth.uid()) in (r.user_a, r.user_b)));

grant select on public.ai_conversation_sessions, public.ai_suggestions to authenticated;
create policy ai_sess_own on public.ai_conversation_sessions for select to authenticated using (user_id = (select auth.uid()));
create policy ai_sugg_own on public.ai_suggestions          for select to authenticated using (user_id = (select auth.uid()));
grant select on public.ai_feedback to authenticated;
grant insert (suggestion_id, user_id, rating, reason) on public.ai_feedback to authenticated;
create policy ai_fb_select on public.ai_feedback for select to authenticated using (user_id = (select auth.uid()));
create policy ai_fb_insert on public.ai_feedback for insert to authenticated
  with check (user_id = (select auth.uid())
              and exists (select 1 from public.ai_suggestions s where s.id = suggestion_id and s.user_id = (select auth.uid())));

-- ----------------------------------------------------------- staff-only tables
grant select on public.staff_roles to authenticated;
create policy staff_roles_self on public.staff_roles for select to authenticated using (user_id = (select auth.uid()));
grant select on public.audit_logs to authenticated;
create policy audit_admin on public.audit_logs for select to authenticated
  using (app.has_staff_role(array['administrator']::public.staff_role[]));
-- system_config, ai_provider_settings, notification_campaigns, job_runs, ai_usage_records, ai_interactions,
-- video_processing_jobs, video_moderation_results, video_view_events, apple_notification_events:
-- RLS enabled with no policies => reachable only via service_role (the API / admin backend).
