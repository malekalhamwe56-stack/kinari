-- 0010: realtime events. A NOTIFY on channel `kinari_events` carries IDS ONLY (never message text) plus the list of users who may
-- receive it. The API's RealtimeHub LISTENs and fans events out to each connected user's SSE stream; the client then fetches the
-- actual data through the normal, authorized endpoints. So a leaked event reveals at most "something changed in conversation X".
create or replace function app.emit_message_event() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare members uuid[];
begin
  select coalesce(array_agg(user_id), '{}') into members from public.conversation_members where conversation_id = new.conversation_id;
  perform pg_notify('kinari_events', jsonb_build_object(
    'type', 'message', 'conversationId', new.conversation_id, 'messageId', new.id, 'senderId', new.sender_id, 'to', members)::text);
  return new;
end $$;
create trigger messages_emit after insert or update on public.messages
  for each row execute function app.emit_message_event();

create or replace function app.emit_match_event() returns trigger
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform pg_notify('kinari_events', jsonb_build_object('type', 'match', 'matchId', new.id, 'to', jsonb_build_array(new.user_a, new.user_b))::text);
  return new;
end $$;
create trigger matches_emit after insert on public.matches
  for each row execute function app.emit_match_event();
