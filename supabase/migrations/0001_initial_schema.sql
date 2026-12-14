-- SafeLink Initial Schema (Phase 1 Foundation + Authoritative SOS Flow)
-- PostgreSQL / Supabase Migration 0001

create extension if not exists pgcrypto;

-- ============================================================================
-- 1. ENUMS
-- ============================================================================

create type public.user_role as enum ('sender', 'recipient');

create type public.emergency_session_status as enum (
  'created_local',
  'server_received',
  'pending_cancel_window',
  'cancelled_false_alarm',
  'notifications_queued',
  'dispatching',
  'active',
  'acknowledged',
  'resolved',
  'closed'
);

create type public.location_status as enum (
  'current',
  'stale',
  'last_known',
  'unavailable'
);

create type public.audio_status as enum (
  'not_enabled',
  'awaiting_stream',
  'connecting',
  'live',
  'interrupted',
  'unavailable',
  'stopped'
);

create type public.notification_channel as enum (
  'voice',
  'sms',
  'email'
);

create type public.notification_outbox_kind as enum (
  'initial',
  'unanswered_call_followup',
  'safe_followup'
);

create type public.notification_delivery_status as enum (
  'queued',
  'submitted',
  'accepted',
  'delivered',
  'failed',
  'unknown'
);

create type public.outbox_processing_state as enum (
  'pending',
  'processing',
  'completed',
  'stopped_acknowledged',
  'cancelled',
  'exhausted'
);

-- ============================================================================
-- 2. CORE IDENTITY & PAIRING TABLES (NO PUBLIC SIGNUP)
-- ============================================================================

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role public.user_role not null,
  display_name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.trusted_recipients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  name text not null,
  phone_e164 text not null,
  email text not null,
  is_test_recipient boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Enforce a single active production recipient so alerts cannot fan out or leak.
create unique index trusted_recipients_single_active_prod_idx
  on public.trusted_recipients (is_test_recipient)
  where is_active = true and is_test_recipient = false;

create table public.device_pairing_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  device_label text not null default 'Saesha iPhone',
  created_by uuid references public.profiles(id) on delete set null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  consumed_device_id uuid,
  created_at timestamptz not null default now()
);

create table public.sender_devices (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid references public.profiles(id) on delete set null,
  device_name text not null,
  session_token_hash text not null unique,
  pairing_token_id uuid references public.device_pairing_tokens(id) on delete set null,
  is_active boolean not null default true,
  silent_sos_label text not null default 'Sync completed',
  user_agent text,
  paired_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index sender_devices_active_idx
  on public.sender_devices (is_active)
  where revoked_at is null;

-- ============================================================================
-- 3. EMERGENCY SESSIONS, STATE HISTORY & LOCATION UPDATES
-- ============================================================================

create table public.emergency_sessions (
  id uuid primary key,
  idempotency_key text not null unique,
  sender_device_id uuid not null references public.sender_devices(id),
  recipient_id uuid not null references public.trusted_recipients(id),
  status public.emergency_session_status not null default 'server_received',
  trigger_type text not null check (trigger_type in ('hold_button', 'manual_button', 'silent_sos', 'test_sos')),
  is_test_mode boolean not null default false,
  is_silent_mode boolean not null default false,

  client_created_at timestamptz,
  server_received_at timestamptz not null default now(),
  dispatch_at timestamptz not null,
  cancelled_at timestamptz,
  dispatched_at timestamptz,
  acknowledged_at timestamptz,
  acknowledged_by uuid references public.profiles(id),
  acknowledgement_channel text check (acknowledgement_channel in ('dashboard', 'voice_dtmf')),
  safe_reported_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,

  -- Separate location status & latest snapshot (never fabricated)
  location_status public.location_status not null default 'unavailable',
  latitude double precision check (latitude is null or (latitude between -90 and 90)),
  longitude double precision check (longitude is null or (longitude between -180 and 180)),
  accuracy_meters double precision check (accuracy_meters is null or accuracy_meters >= 0),
  location_captured_at timestamptz,
  location_sequence integer,

  -- Separate live-audio status (v1 WebRTC)
  audio_status public.audio_status not null default 'not_enabled',

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint emergency_sessions_location_consistency check (
    (latitude is null and longitude is null and location_status = 'unavailable')
    or
    (latitude is not null and longitude is not null and location_status <> 'unavailable')
  )
);

create index emergency_sessions_pending_dispatch_idx
  on public.emergency_sessions (dispatch_at)
  where status = 'pending_cancel_window';

create index emergency_sessions_status_created_idx
  on public.emergency_sessions (status, created_at desc);

create table public.session_state_transitions (
  id bigserial primary key,
  session_id uuid not null references public.emergency_sessions(id) on delete cascade,
  from_state public.emergency_session_status,
  to_state public.emergency_session_status not null,
  actor_type text not null check (actor_type in ('sender_device', 'recipient_user', 'server_worker', 'system', 'telephony_webhook')),
  actor_id text,
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index session_state_transitions_session_idx
  on public.session_state_transitions (session_id, id asc);

create table public.location_updates (
  id bigserial primary key,
  session_id uuid not null references public.emergency_sessions(id) on delete cascade,
  sender_device_id uuid not null references public.sender_devices(id),
  sequence_number integer not null check (sequence_number >= 0),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  accuracy_meters double precision check (accuracy_meters is null or accuracy_meters >= 0),
  location_status public.location_status not null,
  captured_at timestamptz,
  received_at timestamptz not null default now(),
  unique (session_id, sequence_number)
);

create index location_updates_session_seq_idx
  on public.location_updates (session_id, sequence_number desc);

-- ============================================================================
-- 4. NOTIFICATION OUTBOX, ATTEMPTS & WEBHOOK DEDUPLICATION
-- ============================================================================

create table public.notification_outbox (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.emergency_sessions(id) on delete cascade,
  recipient_id uuid not null references public.trusted_recipients(id),
  channel public.notification_channel not null,
  outbox_kind public.notification_outbox_kind not null default 'initial',
  outbox_state public.outbox_processing_state not null default 'pending',
  delivery_status public.notification_delivery_status not null default 'queued',
  attempt_count integer not null default 0 check (attempt_count >= 0),
  max_attempts integer not null check (max_attempts >= 1),
  next_attempt_at timestamptz not null default now(),
  last_provider text,
  last_provider_message_id text,
  last_error text,
  locked_at timestamptz,
  locked_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, channel, outbox_kind)
);

create index notification_outbox_due_idx
  on public.notification_outbox (next_attempt_at)
  where outbox_state = 'pending';

create index notification_outbox_session_idx
  on public.notification_outbox (session_id);

create table public.notification_attempts (
  id uuid primary key default gen_random_uuid(),
  outbox_id uuid not null references public.notification_outbox(id) on delete cascade,
  session_id uuid not null references public.emergency_sessions(id) on delete cascade,
  channel public.notification_channel not null,
  attempt_number integer not null check (attempt_number >= 1),
  provider text not null,
  provider_message_id text,
  delivery_status public.notification_delivery_status not null,
  provider_raw_status text,
  http_status integer,
  error_code text,
  error_message text,
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (outbox_id, attempt_number)
);

create index notification_attempts_provider_msg_idx
  on public.notification_attempts (provider, provider_message_id)
  where provider_message_id is not null;

create table public.provider_webhook_events (
  id bigserial primary key,
  provider text not null,
  provider_event_id text not null,
  event_type text not null,
  signature_verified boolean not null default false,
  payload jsonb not null,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (provider, provider_event_id)
);

-- ============================================================================
-- 5. SECURITY: AUDIT LOG & SERVERLESS RATE LIMITING
-- ============================================================================

create table public.audit_logs (
  id bigserial primary key,
  event_type text not null,
  actor_type text not null,
  actor_id text,
  session_id uuid references public.emergency_sessions(id) on delete set null,
  ip_hash text,
  user_agent text,
  outcome text not null check (outcome in ('success', 'rejected', 'error', 'rate_limited')),
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index audit_logs_created_idx on public.audit_logs (created_at desc);
create index audit_logs_session_idx on public.audit_logs (session_id) where session_id is not null;

create table public.rate_limit_buckets (
  bucket_key text primary key,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 0)
);

-- ============================================================================
-- 6. INTEGRITY TRIGGERS (TIMESTAMPS & TEST-MODE ISOLATION)
-- ============================================================================

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger profiles_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

create trigger trusted_recipients_updated_at
  before update on public.trusted_recipients
  for each row execute function public.set_updated_at();

create trigger emergency_sessions_updated_at
  before update on public.emergency_sessions
  for each row execute function public.set_updated_at();

create trigger notification_outbox_updated_at
  before update on public.notification_outbox
  for each row execute function public.set_updated_at();

create trigger notification_attempts_updated_at
  before update on public.notification_attempts
  for each row execute function public.set_updated_at();

-- Hard DB guard: test-mode sessions can NEVER point to a production recipient,
-- and production sessions can NEVER point to a test recipient.
create or replace function public.enforce_session_recipient_isolation()
returns trigger
language plpgsql
as $$
declare
  v_is_test_recipient boolean;
  v_is_active boolean;
begin
  select is_test_recipient, is_active
    into v_is_test_recipient, v_is_active
  from public.trusted_recipients
  where id = new.recipient_id;

  if not found or not v_is_active then
    raise exception 'Recipient % is missing or inactive', new.recipient_id;
  end if;

  if v_is_test_recipient <> new.is_test_mode then
    raise exception 'Test-mode isolation violation: session is_test_mode=% cannot target recipient with is_test_recipient=%',
      new.is_test_mode, v_is_test_recipient;
  end if;

  return new;
end;
$$;

create trigger emergency_sessions_recipient_isolation
  before insert or update of recipient_id, is_test_mode on public.emergency_sessions
  for each row execute function public.enforce_session_recipient_isolation();

-- ============================================================================
-- 7. ROW LEVEL SECURITY (RLS)
-- ============================================================================

alter table public.profiles enable row level security;
alter table public.trusted_recipients enable row level security;
alter table public.device_pairing_tokens enable row level security;
alter table public.sender_devices enable row level security;
alter table public.emergency_sessions enable row level security;
alter table public.session_state_transitions enable row level security;
alter table public.location_updates enable row level security;
alter table public.notification_outbox enable row level security;
alter table public.notification_attempts enable row level security;
alter table public.provider_webhook_events enable row level security;
alter table public.audit_logs enable row level security;
alter table public.rate_limit_buckets enable row level security;

create or replace function public.is_recipient_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.role = 'recipient'
  );
$$;

-- profiles: users can read only their own profile
create policy profiles_select_own
  on public.profiles for select
  to authenticated
  using (id = auth.uid());

-- trusted_recipients: authenticated recipient only
create policy trusted_recipients_recipient_select
  on public.trusted_recipients for select
  to authenticated
  using (public.is_recipient_user());

-- sender_devices: authenticated recipient can inspect paired devices
create policy sender_devices_recipient_select
  on public.sender_devices for select
  to authenticated
  using (public.is_recipient_user());

-- emergency_sessions: authenticated recipient can view all sessions (prod & test)
create policy emergency_sessions_recipient_select
  on public.emergency_sessions for select
  to authenticated
  using (public.is_recipient_user());

-- session_state_transitions: authenticated recipient read-only
create policy session_state_transitions_recipient_select
  on public.session_state_transitions for select
  to authenticated
  using (public.is_recipient_user());

-- location_updates: authenticated recipient read-only
create policy location_updates_recipient_select
  on public.location_updates for select
  to authenticated
  using (public.is_recipient_user());

-- notification_outbox & notification_attempts: authenticated recipient read-only
create policy notification_outbox_recipient_select
  on public.notification_outbox for select
  to authenticated
  using (public.is_recipient_user());

create policy notification_attempts_recipient_select
  on public.notification_attempts for select
  to authenticated
  using (public.is_recipient_user());

-- audit_logs: authenticated recipient read-only
create policy audit_logs_recipient_select
  on public.audit_logs for select
  to authenticated
  using (public.is_recipient_user());

-- device_pairing_tokens, provider_webhook_events, rate_limit_buckets:
-- RLS enabled with zero client policies (service_role only).

-- ============================================================================
-- 8. ATOMIC SERVER RPCS (SOS FLOW + RATE LIMIT)
-- ============================================================================

create or replace function public.check_rate_limit(
  p_bucket_key text,
  p_window_seconds integer,
  p_max_requests integer
)
returns table (
  allowed boolean,
  remaining integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_now timestamptz := now();
  v_window_start timestamptz;
  v_count integer;
begin
  insert into public.rate_limit_buckets (bucket_key, window_started_at, request_count)
  values (p_bucket_key, v_now, 1)
  on conflict (bucket_key) do update
    set window_started_at = case
          when public.rate_limit_buckets.window_started_at + make_interval(secs => p_window_seconds) <= v_now
            then v_now
          else public.rate_limit_buckets.window_started_at
        end,
        request_count = case
          when public.rate_limit_buckets.window_started_at + make_interval(secs => p_window_seconds) <= v_now
            then 1
          else public.rate_limit_buckets.request_count + 1
        end
  returning window_started_at, request_count
    into v_window_start, v_count;

  allowed := v_count <= p_max_requests;
  remaining := greatest(p_max_requests - v_count, 0);
  reset_at := v_window_start + make_interval(secs => p_window_seconds);
  return next;
end;
$$;

create or replace function public.create_emergency_session(
  p_event_id uuid,
  p_idempotency_key text,
  p_sender_device_id uuid,
  p_trigger_type text,
  p_is_test_mode boolean,
  p_is_silent_mode boolean,
  p_client_created_at timestamptz,
  p_location_status public.location_status,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy_meters double precision,
  p_location_captured_at timestamptz,
  p_location_sequence integer,
  p_ip_hash text default null,
  p_user_agent text default null
)
returns table (
  deduplicated boolean,
  conflict_reason text,
  session_id uuid,
  status public.emergency_session_status,
  server_received_at timestamptz,
  dispatch_at timestamptz,
  is_test_mode boolean,
  is_silent_mode boolean,
  location_status public.location_status,
  audio_status public.audio_status
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_now timestamptz := now();
  v_dispatch_at timestamptz := v_now + interval '7 seconds';
  v_existing public.emergency_sessions%rowtype;
  v_recipient_id uuid;
begin
  -- 1. Idempotency check (keyed on idempotency_key)
  select *
    into v_existing
  from public.emergency_sessions s
  where s.idempotency_key = p_idempotency_key
  for share;

  if found then
    if v_existing.sender_device_id <> p_sender_device_id then
      conflict_reason := 'IDEMPOTENCY_KEY_DEVICE_MISMATCH';
      return next;
      return;
    end if;

    deduplicated := true;
    conflict_reason := null;
    session_id := v_existing.id;
    status := v_existing.status;
    server_received_at := v_existing.server_received_at;
    dispatch_at := v_existing.dispatch_at;
    is_test_mode := v_existing.is_test_mode;
    is_silent_mode := v_existing.is_silent_mode;
    location_status := v_existing.location_status;
    audio_status := v_existing.audio_status;
    return next;
    return;
  end if;

  -- 2. Prevent reusing an event_id with a different idempotency_key
  if exists (select 1 from public.emergency_sessions s where s.id = p_event_id) then
    conflict_reason := 'EVENT_ID_ALREADY_EXISTS';
    return next;
    return;
  end if;

  -- 3. Resolve recipient strictly isolated by test mode
  select r.id
    into v_recipient_id
  from public.trusted_recipients r
  where r.is_active = true
    and r.is_test_recipient = p_is_test_mode
  order by r.created_at asc
  limit 1;

  if v_recipient_id is null then
    conflict_reason := case
      when p_is_test_mode then 'NO_TEST_RECIPIENT_CONFIGURED'
      else 'NO_PRODUCTION_RECIPIENT_CONFIGURED'
    end;
    return next;
    return;
  end if;

  -- 4. Insert initially in server_received, then transition atomically to pending_cancel_window
  insert into public.emergency_sessions (
    id,
    idempotency_key,
    sender_device_id,
    recipient_id,
    status,
    trigger_type,
    is_test_mode,
    is_silent_mode,
    client_created_at,
    server_received_at,
    dispatch_at,
    location_status,
    latitude,
    longitude,
    accuracy_meters,
    location_captured_at,
    location_sequence,
    audio_status
  )
  values (
    p_event_id,
    p_idempotency_key,
    p_sender_device_id,
    v_recipient_id,
    'server_received',
    p_trigger_type,
    p_is_test_mode,
    p_is_silent_mode,
    p_client_created_at,
    v_now,
    v_dispatch_at,
    p_location_status,
    p_latitude,
    p_longitude,
    p_accuracy_meters,
    p_location_captured_at,
    case when p_latitude is not null then coalesce(p_location_sequence, 0) else null end,
    'not_enabled'
  );

  insert into public.session_state_transitions (
    session_id, from_state, to_state, actor_type, actor_id, reason, metadata
  )
  values
    (
      p_event_id,
      'created_local',
      'server_received',
      'sender_device',
      p_sender_device_id::text,
      'SOS payload persisted on server',
      jsonb_build_object(
        'trigger_type', p_trigger_type,
        'client_created_at', p_client_created_at,
        'location_status', p_location_status
      )
    ),
    (
      p_event_id,
      'server_received',
      'pending_cancel_window',
      'system',
      'sos_api',
      'Authoritative 7-second cancel window started',
      jsonb_build_object('dispatch_at', v_dispatch_at)
    );

  update public.emergency_sessions
     set status = 'pending_cancel_window'
   where id = p_event_id;

  -- 5. Record initial GPS fix in location_updates if coordinates were supplied
  if p_latitude is not null and p_longitude is not null then
    insert into public.location_updates (
      session_id,
      sender_device_id,
      sequence_number,
      latitude,
      longitude,
      accuracy_meters,
      location_status,
      captured_at,
      received_at
    )
    values (
      p_event_id,
      p_sender_device_id,
      coalesce(p_location_sequence, 0),
      p_latitude,
      p_longitude,
      p_accuracy_meters,
      p_location_status,
      p_location_captured_at,
      v_now
    );
  end if;

  -- 6. Update device last_seen_at & append audit log
  update public.sender_devices
     set last_seen_at = v_now
   where id = p_sender_device_id;

  insert into public.audit_logs (
    event_type, actor_type, actor_id, session_id, ip_hash, user_agent, outcome, details
  )
  values (
    'sos.created',
    'sender_device',
    p_sender_device_id::text,
    p_event_id,
    p_ip_hash,
    p_user_agent,
    'success',
    jsonb_build_object(
      'is_test_mode', p_is_test_mode,
      'is_silent_mode', p_is_silent_mode,
      'location_status', p_location_status,
      'dispatch_at', v_dispatch_at
    )
  );

  deduplicated := false;
  conflict_reason := null;
  session_id := p_event_id;
  status := 'pending_cancel_window';
  server_received_at := v_now;
  dispatch_at := v_dispatch_at;
  is_test_mode := p_is_test_mode;
  is_silent_mode := p_is_silent_mode;
  location_status := p_location_status;
  audio_status := 'not_enabled';
  return next;
end;
$$;

create or replace function public.cancel_emergency_session(
  p_session_id uuid,
  p_sender_device_id uuid,
  p_reason text default 'Cancelled by sender within 7s window'
)
returns table (
  cancelled boolean,
  error_code text,
  status public.emergency_session_status
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_session public.emergency_sessions%rowtype;
  v_now timestamptz := now();
begin
  select *
    into v_session
  from public.emergency_sessions s
  where s.id = p_session_id
  for update;

  if not found then
    cancelled := false;
    error_code := 'NOT_FOUND';
    return next;
    return;
  end if;

  if v_session.sender_device_id <> p_sender_device_id then
    cancelled := false;
    error_code := 'FORBIDDEN';
    return next;
    return;
  end if;

  if v_session.status = 'cancelled_false_alarm' then
    cancelled := true;
    error_code := null;
    status := v_session.status;
    return next;
    return;
  end if;

  if v_session.status not in ('server_received', 'pending_cancel_window') or v_now >= v_session.dispatch_at then
    cancelled := false;
    error_code := 'ALREADY_DISPATCHED';
    status := v_session.status;
    return next;
    return;
  end if;

  update public.emergency_sessions s
     set status = 'cancelled_false_alarm',
         cancelled_at = v_now
   where s.id = p_session_id;

  insert into public.session_state_transitions (
    session_id, from_state, to_state, actor_type, actor_id, reason
  )
  values (
    p_session_id,
    v_session.status,
    'cancelled_false_alarm',
    'sender_device',
    p_sender_device_id::text,
    p_reason
  );

  insert into public.audit_logs (
    event_type, actor_type, actor_id, session_id, outcome, details
  )
  values (
    'sos.cancelled',
    'sender_device',
    p_sender_device_id::text,
    p_session_id,
    'success',
    jsonb_build_object('cancelled_at', v_now, 'dispatch_at', v_session.dispatch_at)
  );

  cancelled := true;
  error_code := null;
  status := 'cancelled_false_alarm';
  return next;
end;
$$;

create or replace function public.send_now_emergency_session(
  p_session_id uuid,
  p_sender_device_id uuid
)
returns table (
  accepted boolean,
  error_code text,
  status public.emergency_session_status,
  dispatch_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_session public.emergency_sessions%rowtype;
  v_now timestamptz := now();
begin
  select *
    into v_session
  from public.emergency_sessions s
  where s.id = p_session_id
  for update;

  if not found then
    accepted := false;
    error_code := 'NOT_FOUND';
    return next;
    return;
  end if;

  if v_session.sender_device_id <> p_sender_device_id then
    accepted := false;
    error_code := 'FORBIDDEN';
    return next;
    return;
  end if;

  if v_session.status = 'cancelled_false_alarm' then
    accepted := false;
    error_code := 'ALREADY_CANCELLED';
    status := v_session.status;
    dispatch_at := v_session.dispatch_at;
    return next;
    return;
  end if;

  if v_session.status in ('pending_cancel_window', 'server_received') then
    update public.emergency_sessions s
       set dispatch_at = least(s.dispatch_at, v_now)
     where s.id = p_session_id
     returning s.dispatch_at into dispatch_at;

    insert into public.audit_logs (
      event_type, actor_type, actor_id, session_id, outcome, details
    )
    values (
      'sos.send_now',
      'sender_device',
      p_sender_device_id::text,
      p_session_id,
      'success',
      jsonb_build_object('dispatch_at', dispatch_at)
    );
  else
    dispatch_at := v_session.dispatch_at;
  end if;

  accepted := true;
  error_code := null;
  status := v_session.status;
  return next;
end;
$$;

-- Atomically claims due sessions and creates all 3 independent outbox rows in one transaction.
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
      '7-second cancel window expired without cancel'
    );

    -- Create all three independent channels in the same transaction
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

create or replace function public.acknowledge_emergency_session(
  p_session_id uuid,
  p_recipient_user_id uuid,
  p_channel text default 'dashboard'
)
returns table (
  acknowledged boolean,
  error_code text,
  status public.emergency_session_status,
  acknowledged_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_session public.emergency_sessions%rowtype;
  v_now timestamptz := now();
begin
  select *
    into v_session
  from public.emergency_sessions s
  where s.id = p_session_id
  for update;

  if not found then
    acknowledged := false;
    error_code := 'NOT_FOUND';
    return next;
    return;
  end if;

  if v_session.status in ('cancelled_false_alarm', 'resolved', 'closed') then
    acknowledged := false;
    error_code := 'INVALID_STATE_FOR_ACK';
    status := v_session.status;
    return next;
    return;
  end if;

  if v_session.status = 'acknowledged' then
    acknowledged := true;
    error_code := null;
    status := v_session.status;
    acknowledged_at := v_session.acknowledged_at;
    return next;
    return;
  end if;

  update public.emergency_sessions s
     set status = 'acknowledged',
         acknowledged_at = v_now,
         acknowledged_by = p_recipient_user_id,
         acknowledgement_channel = p_channel
   where s.id = p_session_id;

  -- Stop further redundant retries immediately
  update public.notification_outbox o
     set outbox_state = 'stopped_acknowledged',
         locked_at = null,
         locked_by = null
   where o.session_id = p_session_id
     and o.outbox_state = 'pending';

  insert into public.session_state_transitions (
    session_id, from_state, to_state, actor_type, actor_id, reason, metadata
  )
  values (
    p_session_id,
    v_session.status,
    'acknowledged',
    'recipient_user',
    coalesce(p_recipient_user_id::text, p_channel),
    'Recipient acknowledged SOS',
    jsonb_build_object('channel', p_channel)
  );

  insert into public.audit_logs (
    event_type, actor_type, actor_id, session_id, outcome, details
  )
  values (
    'sos.acknowledged',
    'recipient_user',
    coalesce(p_recipient_user_id::text, p_channel),
    p_session_id,
    'success',
    jsonb_build_object('channel', p_channel, 'acknowledged_at', v_now)
  );

  acknowledged := true;
  error_code := null;
  status := 'acknowledged';
  acknowledged_at := v_now;
  return next;
end;
$$;

-- ============================================================================
-- 9. LOCK DOWN SECURITY DEFINER RPCS TO SERVICE_ROLE ONLY
-- ============================================================================

revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;

revoke all on function public.create_emergency_session(
  uuid, text, uuid, text, boolean, boolean, timestamptz,
  public.location_status, double precision, double precision, double precision, timestamptz, integer, text, text
) from public, anon, authenticated;
grant execute on function public.create_emergency_session(
  uuid, text, uuid, text, boolean, boolean, timestamptz,
  public.location_status, double precision, double precision, double precision, timestamptz, integer, text, text
) to service_role;

revoke all on function public.cancel_emergency_session(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.cancel_emergency_session(uuid, uuid, text) to service_role;

revoke all on function public.send_now_emergency_session(uuid, uuid) from public, anon, authenticated;
grant execute on function public.send_now_emergency_session(uuid, uuid) to service_role;

revoke all on function public.dispatch_due_emergency_sessions(text, integer) from public, anon, authenticated;
grant execute on function public.dispatch_due_emergency_sessions(text, integer) to service_role;

revoke all on function public.acknowledge_emergency_session(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.acknowledge_emergency_session(uuid, uuid, text) to service_role;

-- ============================================================================
-- 10. REALTIME PUBLICATION
-- ============================================================================

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table
      public.emergency_sessions,
      public.notification_outbox,
      public.location_updates;
  end if;
exception
  when duplicate_object then null;
end $$;
