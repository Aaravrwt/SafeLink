-- SafeLink Migration 0002: Fix ambiguous PL/pgSQL variable/column references in RPCs
-- Run this in Supabase SQL Editor if 0001_initial_schema.sql was already applied.

create or replace function public.dispatch_due_emergency_sessions(
  p_worker_id text,
  p_limit integer default 10
)
returns table (
  session_id uuid,
  recipient_id uuid,
  is_test_mode boolean
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_now timestamptz := now();
  v_row record;
begin
  for v_row in
    select s.id, s.recipient_id, s.is_test_mode, s.status
    from public.emergency_sessions s
    where s.status = 'pending_cancel_window'
      and s.dispatch_at <= v_now
    order by s.dispatch_at asc
    limit p_limit
    for update skip locked
  loop
    update public.emergency_sessions
       set status = 'notifications_queued',
           dispatched_at = v_now
     where id = v_row.id;

    insert into public.session_state_transitions (
      session_id, from_state, to_state, actor_type, actor_id, reason
    )
    values (
      v_row.id,
      v_row.status,
      'notifications_queued',
      'server_worker',
      p_worker_id,
      'Cancel window closed without cancel'
    );

    insert into public.notification_outbox (
      session_id, recipient_id, channel, outbox_kind, outbox_state, delivery_status, max_attempts, next_attempt_at
    )
    values
      (v_row.id, v_row.recipient_id, 'voice', 'initial', 'pending', 'queued', 10, v_now),
      (v_row.id, v_row.recipient_id, 'sms',   'initial', 'pending', 'queued', 4,  v_now),
      (v_row.id, v_row.recipient_id, 'email', 'initial', 'pending', 'queued', 4,  v_now)
    on conflict (session_id, channel, outbox_kind) do nothing;

    insert into public.audit_logs (
      event_type, actor_type, actor_id, session_id, outcome, details
    )
    values (
      'sos.notifications_queued',
      'server_worker',
      p_worker_id,
      v_row.id,
      'success',
      jsonb_build_object('channels', array['voice', 'sms', 'email'], 'is_test_mode', v_row.is_test_mode)
    );

    session_id := v_row.id;
    recipient_id := v_row.recipient_id;
    is_test_mode := v_row.is_test_mode;
    return next;
  end loop;
end;
$$;

revoke all on function public.dispatch_due_emergency_sessions(text, integer) from public, anon, authenticated;
grant execute on function public.dispatch_due_emergency_sessions(text, integer) to service_role;

NOTIFY pgrst, 'reload schema';
