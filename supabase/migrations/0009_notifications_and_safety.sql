-- 0009: notification fan-out, report intake with evidence snapshots, staff case decisions.
-- Everything here is SECURITY DEFINER and executable by service_role only (called by the API, never by clients).

-- ------------------------------------------------------------ notifications
-- Payloads carry ids only. Message text is NEVER copied into a notification (lock-screen / push privacy).
create or replace function app.notify_new_message() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  if new.kind = 'system' then return new; end if;
  insert into public.notifications (user_id, type, payload, locale)
  select cm.user_id, 'message', jsonb_build_object('conversation_id', new.conversation_id), u.preferred_language
    from public.conversation_members cm
    join public.users u on u.id = cm.user_id
   where cm.conversation_id = new.conversation_id and cm.user_id <> new.sender_id
     and not cm.muted and u.status = 'active';
  return new;
end $$;
create trigger messages_notify after insert on public.messages
  for each row execute function app.notify_new_message();

create or replace function app.notify_new_match() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  insert into public.notifications (user_id, type, payload, locale)
  select u.id, 'match', jsonb_build_object('match_id', new.id), u.preferred_language
    from public.users u where u.id in (new.user_a, new.user_b) and u.status = 'active';
  return new;
end $$;
create trigger matches_notify after insert on public.matches
  for each row execute function app.notify_new_match();

-- ------------------------------------------------------------ report intake
-- Evidence = a frozen copy of the recent conversation, taken at report time, so deleting/editing messages afterwards
-- cannot destroy it. Only the reporter can attach a conversation they are actually a member of.
create or replace function app.create_report(
  p_reporter uuid, p_reported uuid, p_category text, p_details text,
  p_conversation uuid default null, p_message uuid default null)
returns uuid language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare rid uuid; ev jsonb := '[]'::jsonb; prio smallint; src_ok boolean;
begin
  if p_reporter = p_reported then raise exception 'cannot report yourself' using errcode = '22023'; end if;
  if not exists (select 1 from public.users where id = p_reported) then raise exception 'unknown user' using errcode = 'P0002'; end if;

  if p_conversation is not null then
    select exists (select 1 from public.conversation_members where conversation_id = p_conversation and user_id = p_reporter)
       and exists (select 1 from public.conversation_members where conversation_id = p_conversation and user_id = p_reported)
      into src_ok;
    if not src_ok then raise exception 'conversation does not involve both users' using errcode = '42501'; end if;
    select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'sender_id', m.sender_id, 'kind', m.kind,
                                                 'body', m.body, 'created_at', m.created_at, 'deleted', m.deleted_at is not null)
                              order by m.created_at), '[]'::jsonb)
      into ev
      from (select * from public.messages where conversation_id = p_conversation order by created_at desc limit 30) m;
  end if;

  insert into public.reports (reporter_id, reported_id, conversation_id, message_id, category, details, evidence)
  values (p_reporter, p_reported, p_conversation, p_message, p_category, p_details, ev) returning id into rid;

  prio := case p_category when 'underage' then 1 when 'sextortion' then 1 when 'violence' then 1 when 'stalking' then 2
                          when 'romance_scam' then 2 when 'scam' then 2 when 'harassment' then 2 else 3 end;
  insert into public.moderation_cases (subject_user_id, source, report_id, priority)
  values (p_reported, 'user_report', rid, prio);
  perform app.write_audit(p_reporter, 'user', 'report_created', 'report', rid::text, jsonb_build_object('category', p_category));
  return rid;
end $$;

-- ------------------------------------------------------------ staff decisions
-- Humans decide. The function refuses unknown decisions and never accepts a "system" actor for suspend/ban.
create or replace function app.staff_decide_case(p_staff uuid, p_case uuid, p_decision text, p_reason text)
returns void language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare c public.moderation_cases; role_name text;
begin
  select r.role::text into role_name from public.staff_roles r
   where r.user_id = p_staff and r.role in ('administrator','moderator') order by (r.role = 'administrator') desc limit 1;
  if role_name is null then raise exception 'staff role required' using errcode = '42501'; end if;
  if p_decision not in ('no_action','warning','content_removed','suspended','banned') then
    raise exception 'unknown decision' using errcode = '22023'; end if;
  if p_decision = 'banned' and role_name <> 'administrator' then
    raise exception 'only an administrator can permanently ban' using errcode = '42501'; end if;
  if coalesce(length(trim(p_reason)), 0) < 5 then raise exception 'a written reason is required' using errcode = '22023'; end if;

  select * into c from public.moderation_cases where id = p_case for update;
  if not found then raise exception 'case not found' using errcode = 'P0002'; end if;

  update public.moderation_cases
     set status = 'resolved', decision = p_decision, decision_reason = p_reason, decided_by = p_staff, decided_at = now()
   where id = p_case;
  insert into public.moderation_actions (case_id, actor_id, action, note) values (p_case, p_staff, p_decision, p_reason);
  if c.report_id is not null then
    update public.reports set status = case when p_decision = 'no_action' then 'dismissed' else 'actioned' end where id = c.report_id;
  end if;
  if p_decision = 'suspended' then
    update public.users set status = 'suspended', status_reason = p_reason where id = c.subject_user_id and status <> 'deleted';
    update public.user_sessions set revoked_at = now() where user_id = c.subject_user_id and revoked_at is null;
  elsif p_decision = 'banned' then
    update public.users set status = 'banned', status_reason = p_reason where id = c.subject_user_id and status <> 'deleted';
    update public.user_sessions set revoked_at = now() where user_id = c.subject_user_id and revoked_at is null;
  end if;
  perform app.write_audit(p_staff, role_name, 'case_decided', 'moderation_case', p_case::text,
                          jsonb_build_object('decision', p_decision, 'subject', c.subject_user_id));
end $$;

-- Appeals: a user may appeal a decision on their own case; an administrator/moderator other than the original
-- decision-maker reviews it.
create or replace function app.decide_appeal(p_staff uuid, p_appeal uuid, p_outcome text, p_note text)
returns void language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare a public.appeals; c public.moderation_cases; role_name text;
begin
  select r.role::text into role_name from public.staff_roles r
   where r.user_id = p_staff and r.role in ('administrator','moderator') limit 1;
  if role_name is null then raise exception 'staff role required' using errcode = '42501'; end if;
  if p_outcome not in ('upheld','overturned') then raise exception 'unknown outcome' using errcode = '22023'; end if;
  select * into a from public.appeals where id = p_appeal for update;
  if not found then raise exception 'appeal not found' using errcode = 'P0002'; end if;
  if a.status in ('upheld','overturned') then raise exception 'appeal already decided' using errcode = 'P0001', detail = 'ALREADY_DECIDED'; end if;
  if a.case_id is not null then
    select * into c from public.moderation_cases where id = a.case_id;
    if c.decided_by = p_staff then raise exception 'appeal must be reviewed by a different staff member' using errcode = '42501'; end if;
  end if;
  update public.appeals set status = p_outcome, reviewed_by = p_staff, decided_at = now() where id = p_appeal;
  if p_outcome = 'overturned' and a.case_id is not null then
    update public.moderation_cases set status = 'appealed' where id = a.case_id;
    update public.users set status = 'active', status_reason = null
     where id = a.user_id and status in ('suspended','banned');
  end if;
  perform app.write_audit(p_staff, role_name, 'appeal_decided', 'appeal', p_appeal::text, jsonb_build_object('outcome', p_outcome));
end $$;

revoke all on function app.notify_new_message(), app.notify_new_match(),
  app.create_report(uuid,uuid,text,text,uuid,uuid), app.staff_decide_case(uuid,uuid,text,text),
  app.decide_appeal(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function app.create_report(uuid,uuid,text,text,uuid,uuid), app.staff_decide_case(uuid,uuid,text,text),
  app.decide_appeal(uuid,uuid,text,text) to service_role;
