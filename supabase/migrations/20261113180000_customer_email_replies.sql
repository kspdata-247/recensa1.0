-- Incoming customer replies linked to verified Gmail delivery threads.
-- No automatic outgoing messages.

create table public.customer_email_replies (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  case_id uuid not null,
  connection_id uuid not null references public.company_email_connections(id),
  gmail_message_id text not null,
  gmail_thread_id text not null,
  sender_email text not null,
  subject text,
  body_text text,
  received_at timestamptz not null,
  review_status text not null default 'pending'
    check (review_status in ('pending', 'reviewed')),
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),

  constraint customer_email_replies_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id),

  constraint customer_email_replies_unique_message
    unique (connection_id, gmail_message_id),

  constraint customer_email_replies_review_consistency
    check (
      (review_status = 'pending' and reviewed_by is null and reviewed_at is null)
      or
      (review_status = 'reviewed' and reviewed_by is not null and reviewed_at is not null)
    )
);

create index customer_email_replies_pending_idx
  on public.customer_email_replies (organization_id, case_id, received_at desc)
  where review_status = 'pending';

create index customer_email_replies_thread_idx
  on public.customer_email_replies (connection_id, gmail_thread_id);

alter table public.customer_email_replies enable row level security;

create policy customer_email_replies_select
  on public.customer_email_replies
  for select to authenticated
  using (public.is_organization_member(organization_id));

grant select on public.customer_email_replies to authenticated;

-- Inserts and review updates will use restricted server-side functions.

-- Server-only ingestion. Resolve the case from the original Gmail delivery,
-- never from an untrusted case ID supplied by a synchronization request.

create function public.record_customer_email_reply(
  target_connection_id uuid,
  target_gmail_message_id text,
  target_gmail_thread_id text,
  target_sender_email text,
  target_subject text,
  target_body_text text,
  target_received_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  matched_delivery record;
  reply_uuid uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if nullif(trim(target_gmail_message_id), '') is null
     or nullif(trim(target_gmail_thread_id), '') is null
     or nullif(trim(target_sender_email), '') is null
     or target_received_at is null then
    raise exception 'Invalid Gmail reply';
  end if;

  -- Do not associate ambiguous threads with an arbitrary case.
  if (
    select count(distinct d.case_id)
    from public.collection_message_deliveries d
    where d.connection_id = target_connection_id
      and d.gmail_thread_id = target_gmail_thread_id
      and d.status = 'sent'
  ) <> 1 then
    raise exception 'Gmail thread does not uniquely identify a case';
  end if;

  -- Match a verified recipient and an earlier successful delivery.
  -- Never assign a thread shared by multiple cases to an arbitrary case.
  select d.organization_id, d.case_id, d.recipient_email
  into matched_delivery
  from public.collection_message_deliveries d
  join public.company_email_connections c
    on c.id = d.connection_id
    and c.organization_id = d.organization_id
  where d.connection_id = target_connection_id
    and d.gmail_thread_id = target_gmail_thread_id
    and d.status = 'sent'
    and d.completed_at is not null
    and d.completed_at <= target_received_at
    and lower(trim(d.recipient_email)) =
        lower(trim(target_sender_email))
    and c.provider = 'google'
    and c.status = 'connected'
    and c.gmail_read_enabled = true
  order by d.completed_at desc
  limit 1;

  if not found then
    raise exception 'No matching earlier authorized Gmail delivery found';
  end if;

  -- Serialize incoming replies with outgoing delivery claims.
  perform 1
  from public.collection_cases cc
  where cc.id = matched_delivery.case_id
    and cc.organization_id = matched_delivery.organization_id
  for update;

  if not found then
    raise exception 'Collection case no longer exists';
  end if;

  insert into public.customer_email_replies (
    organization_id, case_id, connection_id,
    gmail_message_id, gmail_thread_id, sender_email,
    subject, body_text, received_at
  )
  values (
    matched_delivery.organization_id,
    matched_delivery.case_id,
    target_connection_id,
    target_gmail_message_id,
    target_gmail_thread_id,
    lower(trim(target_sender_email)),
    left(target_subject, 1000),
    left(target_body_text, 20000),
    target_received_at
  )
  on conflict (connection_id, gmail_message_id)
  do nothing
  returning id into reply_uuid;

  if reply_uuid is null then
    select id into reply_uuid
    from public.customer_email_replies
    where connection_id = target_connection_id
      and gmail_message_id = target_gmail_message_id;
  end if;

  return reply_uuid;
end;
$$;

revoke all on function public.record_customer_email_reply(
  uuid, text, text, text, text, text, timestamptz
) from PUBLIC, anon, authenticated;

grant execute on function public.record_customer_email_reply(
  uuid, text, text, text, text, text, timestamptz
) to service_role;

-- Block new deliveries while customer replies await review.

alter table public.company_email_connections
  add constraint company_email_connections_id_org_unique
  unique (id, organization_id);

create table public.gmail_reply_sync_state (
  connection_id uuid primary key
    references public.company_email_connections(id) on delete cascade,
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  last_history_id text,
  scan_checkpoint_thread_id text,
  scan_checkpoint_started_at timestamptz,
  scan_checkpoint_history_id text,
  last_success_at timestamptz,
  last_full_scan_at timestamptz,
  last_attempt_at timestamptz,
  sync_lease_id uuid,
  sync_lease_expires_at timestamptz,
  last_error_code text,
  sync_status text not null default 'never_synced'
    check (sync_status in (
      'never_synced',
      'syncing',
      'healthy',
      'error',
      'recovery_required'
    )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint gmail_reply_sync_state_connection_org_fk
    foreign key (connection_id, organization_id)
    references public.company_email_connections(id, organization_id)
);

create index gmail_reply_sync_state_org_idx
  on public.gmail_reply_sync_state (organization_id);

alter table public.gmail_reply_sync_state enable row level security;

create policy gmail_reply_sync_state_select
  on public.gmail_reply_sync_state
  for select to authenticated
  using (public.is_organization_member(organization_id));

grant select on public.gmail_reply_sync_state to authenticated;

create or replace function public.claim_collection_message_delivery(
  target_organization_id uuid,
  target_case_id uuid,
  target_draft_id uuid,
  target_connection_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  delivery_uuid uuid;
  sender_address text;
  recipient_address text;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  if not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = current_user_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized';
  end if;

  -- Lock the case and invoice while checking eligibility.
  perform 1
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  where cc.id = target_case_id
    and cc.organization_id = target_organization_id
  for update of cc, i;

  if not found then
    raise exception 'Collection case not found';
  end if;

  -- Serialize delivery claims with edits to the same draft.
  perform 1
  from public.collection_message_drafts d
  where d.id = target_draft_id
    and d.organization_id = target_organization_id
    and d.case_id = target_case_id
  for update;

  if not found then
    raise exception 'Message draft not found';
  end if;

  if not exists (
    select 1
    from public.collection_message_drafts d
    join public.collection_cases cc
      on cc.id = d.case_id
      and cc.organization_id = d.organization_id
    join public.invoices i
      on i.id = cc.invoice_id
      and i.organization_id = cc.organization_id
    where d.id = target_draft_id
      and d.organization_id = target_organization_id
      and d.case_id = target_case_id
      and d.status = 'approved'
      and cc.status not in
        ('disputed', 'resolved', 'payment_promised')
      and i.status = 'open'
      and i.outstanding_amount > 0
      and not exists (
        select 1 from public.invoice_disputes dis
        where dis.case_id = cc.id
          and dis.organization_id = cc.organization_id
          and dis.status in ('open', 'under_review')
      )
      and not exists (
        select 1 from public.payment_commitments pc
        where pc.case_id = cc.id
          and pc.organization_id = cc.organization_id
          and pc.status = 'pending'
      )
       and not exists (
         select 1 from public.customer_email_replies r
         where r.case_id = cc.id
           and r.organization_id = cc.organization_id
           and r.review_status = 'pending'
       )
  ) then
    raise exception 'Approved message is not eligible for sending';
  end if;

  select c.email_address into sender_address
  from public.company_email_connections c
  where c.id = target_connection_id
    and c.organization_id = target_organization_id
    and c.provider = 'google'
    and c.status = 'connected'
    and c.gmail_read_enabled = true
    and exists (
      select 1
      from public.gmail_reply_sync_state gs
      where gs.connection_id = c.id
        and gs.organization_id = c.organization_id
        and gs.sync_status = 'healthy'
        and gs.last_success_at >= now() - interval '15 minutes'
    );

  if sender_address is null then
    raise exception 'Google mailbox unavailable or reply synchronization is not current';
  end if;

  -- Obtain recipient directly from the invoice customer.
  select lower(trim(cu.email))
  into recipient_address
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  join public.customers cu
    on cu.id = i.customer_id
    and cu.organization_id = i.organization_id
  where cc.id = target_case_id
    and cc.organization_id = target_organization_id;

  if recipient_address is null
     or length(recipient_address) not between 3 and 320
     or recipient_address !~
       '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  then
    raise exception 'Customer has no valid email address';
  end if;

  insert into public.collection_message_deliveries (
    organization_id,
    case_id,
    draft_id,
    connection_id,
    sender_email,
    recipient_email,
    requested_by
  )
  values (
    target_organization_id,
    target_case_id,
    target_draft_id,
    target_connection_id,
    sender_address,
    recipient_address,
    current_user_id
  )
  returning id into delivery_uuid;

  return delivery_uuid;
end;
$$;

revoke all on function public.claim_collection_message_delivery(
  uuid, uuid, uuid, uuid
) from public, anon, authenticated;

grant execute on function public.claim_collection_message_delivery(
  uuid, uuid, uuid, uuid
) to authenticated;


-- Ensure synchronization state cannot reference another organization's mailbox.


-- Per-mailbox Gmail synchronization state.
-- Credentials remain in the existing encrypted credentials table.



-- Atomically acquire a Gmail synchronization lease.
-- Only the trusted server can call this function.
create or replace function public.claim_gmail_reply_sync(
  target_connection_id uuid
)
returns table (
  lease_id uuid,
  previous_history_id text,
  organization_id uuid,
  last_success_at timestamptz,
  checkpoint_thread_id text,
  checkpoint_started_at timestamptz,
  checkpoint_history_id text,
  history_start_id text,
  history_page_token text,
  history_target_id text,
  history_pages_complete boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed public.gmail_reply_sync_state%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  insert into public.gmail_reply_sync_state (
    connection_id,
    organization_id
  )
  select c.id, c.organization_id
  from public.company_email_connections c
  where c.id = target_connection_id
    and c.provider = 'google'
    and c.status = 'connected'
    and c.gmail_read_enabled = true
  on conflict (connection_id) do nothing;

  update public.gmail_reply_sync_state s
  set
    sync_lease_id = gen_random_uuid(),
    sync_lease_expires_at = now() + interval '5 minutes',
    sync_status = 'syncing',
    last_attempt_at = now(),
    updated_at = now()
  from public.company_email_connections c
  where s.connection_id = target_connection_id
    and c.id = s.connection_id
    and c.organization_id = s.organization_id
    and c.provider = 'google'
    and c.status = 'connected'
    and c.gmail_read_enabled = true
    and (
      s.sync_lease_id is null
      or s.sync_lease_expires_at < now()
    )
  returning s.* into claimed;

  if not found then
    return;
  end if;

  return query
  select
    claimed.sync_lease_id,
    claimed.last_history_id,
    claimed.organization_id,
    claimed.last_success_at,
    claimed.scan_checkpoint_thread_id,
    claimed.scan_checkpoint_started_at,
    claimed.scan_checkpoint_history_id,
    claimed.history_start_id,
    claimed.history_page_token,
    claimed.history_target_id,
    claimed.history_pages_complete;
end;
$$;

revoke all on function public.claim_gmail_reply_sync(uuid)
  from PUBLIC, anon, authenticated;

grant execute on function public.claim_gmail_reply_sync(uuid)
  to service_role;

-- Finalize synchronization only if this worker still owns the lease.
create or replace function public.complete_gmail_reply_sync(
  target_connection_id uuid,
  target_lease_id uuid,
  target_history_id text,
  target_error_code text default null,
  target_full_scan boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  completed boolean;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_error_code is null
     and nullif(btrim(target_history_id), '') is null then
    raise exception 'Successful sync requires a Gmail history cursor';
  end if;

  -- Serialize finalization with history-page ingestion, which
  -- locks this same state row before updating the queue.
  perform 1
  from public.gmail_reply_sync_state s
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
  for update;

  if not found then
    return false;
  end if;

  -- Never advance the cursor while incremental history ingestion
  -- or queued reply processing is unfinished.
  if target_error_code is null and exists (
    select 1
    from public.gmail_reply_sync_state s
    where s.connection_id = target_connection_id
      and s.sync_lease_id = target_lease_id
      and s.history_start_id is not null
      and not s.history_pages_complete
  ) then
    raise exception 'Gmail history pagination is incomplete';
  end if;

  if target_error_code is null and exists (
    select 1
    from public.gmail_reply_sync_threads q
    where q.connection_id = target_connection_id
      and q.processed_at is null
  ) then
    raise exception 'Pending Gmail reply threads remain';
  end if;

  update public.gmail_reply_sync_state s
  set
    last_history_id = case
      when target_error_code is null then target_history_id
      else s.last_history_id
    end,
    history_start_id = case
      when target_error_code is null then null
      else s.history_start_id
    end,
    history_page_token = case
      when target_error_code is null then null
      else s.history_page_token
    end,
    history_target_id = case
      when target_error_code is null then null
      else s.history_target_id
    end,
    history_pages_complete = case
      when target_error_code is null then false
      else s.history_pages_complete
    end,
    last_success_at = case
      when target_error_code is null then now()
      else s.last_success_at
    end,
    last_full_scan_at = case
      when target_error_code is null and target_full_scan then now()
      else s.last_full_scan_at
    end,
    sync_status = case
      when target_error_code is null then 'healthy'
      when target_error_code = 'HISTORY_NOT_FOUND'
        then 'recovery_required'
      else 'error'
    end,
    last_error_code = target_error_code,
    scan_checkpoint_thread_id = case
      when target_error_code is null then null
      else s.scan_checkpoint_thread_id
    end,
    scan_checkpoint_started_at = case
      when target_error_code is null then null
      else s.scan_checkpoint_started_at
    end,
    scan_checkpoint_history_id = case
      when target_error_code is null then null
      else s.scan_checkpoint_history_id
    end,
    sync_lease_id = null,
    sync_lease_expires_at = null,
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing';

  completed := found;
  return completed;
end;
$$;

revoke all on function public.complete_gmail_reply_sync(
  uuid, uuid, text, text, boolean
) from PUBLIC, anon, authenticated;

grant execute on function public.complete_gmail_reply_sync(
  uuid, uuid, text, text, boolean
) to service_role;

-- Renew an active Gmail synchronization lease.
-- A worker may renew only its own unexpired lease.
create or replace function public.renew_gmail_reply_sync(
  target_connection_id uuid,
  target_lease_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  update public.gmail_reply_sync_state
  set
    sync_lease_expires_at = now() + interval '5 minutes',
    updated_at = now()
  where connection_id = target_connection_id
    and sync_lease_id = target_lease_id
    and sync_lease_expires_at > now()
    and sync_status = 'syncing';

  return found;
end;
$$;

revoke all on function public.renew_gmail_reply_sync(
  uuid, uuid
) from PUBLIC, anon, authenticated;

grant execute on function public.renew_gmail_reply_sync(
  uuid, uuid
) to service_role;

-- Save progress only after an entire Gmail thread has been processed.
create or replace function public.checkpoint_gmail_reply_sync(
  target_connection_id uuid,
  target_lease_id uuid,
  target_scan_started_at timestamptz,
  target_thread_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_scan_started_at is null
     or nullif(target_thread_id, '') is null then
    raise exception 'Invalid thread checkpoint';
  end if;

  update public.gmail_reply_sync_state s
  set
    scan_checkpoint_started_at = target_scan_started_at,
    scan_checkpoint_thread_id = target_thread_id,
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
    and (
      s.scan_checkpoint_started_at is null
      or s.scan_checkpoint_started_at = target_scan_started_at
    )
    and (
      s.scan_checkpoint_thread_id is null
      or target_thread_id collate "C" > s.scan_checkpoint_thread_id collate "C"
    );

  return found;
end;
$$;

revoke all on function public.checkpoint_gmail_reply_sync(
  uuid, uuid, timestamptz, text
) from PUBLIC, anon, authenticated;

grant execute on function public.checkpoint_gmail_reply_sync(
  uuid, uuid, timestamptz, text
) to service_role;

-- Release a worker after a partial scan without marking it successful.
-- Preserve its checkpoint and Gmail history cursor for the next run.
create or replace function public.pause_gmail_reply_sync(
  target_connection_id uuid,
  target_lease_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  update public.gmail_reply_sync_state s
  set
    sync_status = 'never_synced',
    sync_lease_id = null,
    sync_lease_expires_at = null,
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing';

  return found;
end;
$$;

revoke all on function public.pause_gmail_reply_sync(
  uuid, uuid
) from PUBLIC, anon, authenticated;

grant execute on function public.pause_gmail_reply_sync(
  uuid, uuid
) to service_role;

-- Return a bounded page of tracked Gmail conversations.
-- Only the trusted synchronization worker may invoke this function.
create or replace function public.list_tracked_gmail_threads(
  target_connection_id uuid,
  target_after_thread_id text,
  target_scan_started_at timestamptz,
  target_limit integer default 25
)
returns table (gmail_thread_id text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_scan_started_at is null
     or target_limit < 1
     or target_limit > 100 then
    raise exception 'Invalid thread scan parameters';
  end if;

  return query
  select distinct d.gmail_thread_id collate "C" as gmail_thread_id
  from public.collection_message_deliveries d
  where d.connection_id = target_connection_id
    and d.status = 'sent'
    and d.gmail_thread_id is not null
    and d.completed_at is not null
    and d.completed_at <= target_scan_started_at
    and (
      target_after_thread_id is null
      or d.gmail_thread_id collate "C" > target_after_thread_id collate "C"
    )
  order by d.gmail_thread_id collate "C"
  limit target_limit;
end;
$$;

revoke all on function public.list_tracked_gmail_threads(
  uuid, text, timestamptz, integer
) from PUBLIC, anon, authenticated;

grant execute on function public.list_tracked_gmail_threads(
  uuid, text, timestamptz, integer
) to service_role;

-- Return all sent deliveries belonging to one tracked Gmail conversation.
create or replace function public.list_tracked_gmail_thread_deliveries(
  target_connection_id uuid,
  target_thread_id text,
  target_scan_started_at timestamptz
)
returns table (
  id uuid,
  case_id uuid,
  gmail_thread_id text,
  recipient_email text,
  completed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  return query
  select d.id, d.case_id, d.gmail_thread_id,
         d.recipient_email, d.completed_at
  from public.collection_message_deliveries d
  where d.connection_id = target_connection_id
    and d.gmail_thread_id = target_thread_id
    and d.status = 'sent'
    and d.completed_at <= target_scan_started_at
  order by d.completed_at, d.id
  limit 501;
end;
$$;

revoke all on function public.list_tracked_gmail_thread_deliveries(
  uuid, text, timestamptz
) from PUBLIC, anon, authenticated;

grant execute on function public.list_tracked_gmail_thread_deliveries(
  uuid, text, timestamptz
) to service_role;

-- Independently count deliveries so API row limits cannot hide truncation.
create or replace function public.count_tracked_gmail_thread_deliveries(
  target_connection_id uuid,
  target_thread_id text,
  target_scan_started_at timestamptz
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery_count bigint;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  select count(*)
  into delivery_count
  from public.collection_message_deliveries d
  where d.connection_id = target_connection_id
    and d.gmail_thread_id = target_thread_id
    and d.status = 'sent'
    and d.completed_at <= target_scan_started_at;

  return delivery_count;
end;
$$;

revoke all on function public.count_tracked_gmail_thread_deliveries(
  uuid, text, timestamptz
) from PUBLIC, anon, authenticated;

grant execute on function public.count_tracked_gmail_thread_deliveries(
  uuid, text, timestamptz
) to service_role;

-- Initialize a full scan once; preserve its original history cursor
-- and snapshot boundary across retries and paused batches.
create or replace function public.initialize_gmail_reply_scan(
  target_connection_id uuid,
  target_lease_id uuid,
  target_history_id text,
  target_scan_started_at timestamptz
)
returns table (
  scan_history_id text,
  scan_started_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if nullif(btrim(target_history_id), '') is null
     or target_scan_started_at is null then
    raise exception 'Invalid Gmail scan initialization';
  end if;

  return query
  update public.gmail_reply_sync_state s
  set
    scan_checkpoint_history_id = coalesce(
      s.scan_checkpoint_history_id, target_history_id
    ),
    scan_checkpoint_started_at = coalesce(
      s.scan_checkpoint_started_at, target_scan_started_at
    ),
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
  returning
    s.scan_checkpoint_history_id,
    s.scan_checkpoint_started_at;
end;
$$;

revoke all on function public.initialize_gmail_reply_scan(
  uuid, uuid, text, timestamptz
) from PUBLIC, anon, authenticated;

grant execute on function public.initialize_gmail_reply_scan(
  uuid, uuid, text, timestamptz
) to service_role;

-- Durable queue for Gmail history changes. A message can appear in
-- multiple history events; the unique key prevents duplicate work.
create table public.gmail_reply_sync_threads (
  connection_id uuid not null,
  organization_id uuid not null,
  gmail_thread_id text not null,
  queued_at timestamptz not null default now(),
  processed_at timestamptz,
  primary key (connection_id, gmail_thread_id),
  constraint gmail_reply_sync_threads_connection_fk
    foreign key (connection_id, organization_id)
    references public.company_email_connections (id, organization_id)
    on delete cascade
);

create index gmail_reply_sync_threads_pending_idx
  on public.gmail_reply_sync_threads (connection_id, queued_at)
  where processed_at is null;

alter table public.gmail_reply_sync_threads enable row level security;

-- Queue access is restricted to the server-side synchronization worker.
revoke all on public.gmail_reply_sync_threads
  from PUBLIC, anon, authenticated;

grant select, insert, update, delete
  on public.gmail_reply_sync_threads to service_role;

-- Store the Gmail pagination position between worker executions.
alter table public.gmail_reply_sync_state
  add column history_start_id text,
  add column history_page_token text,
  add column history_target_id text,
  add column history_pages_complete boolean not null default false;

create or replace function public.enqueue_gmail_reply_history_page(
  target_connection_id uuid,
  target_lease_id uuid,
  target_thread_ids text[],
  target_next_page_token text,
  target_history_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if nullif(btrim(target_history_id), '') is null then
    raise exception 'Missing Gmail history ID';
  end if;

  -- Serialize queue writes and checkpoint advancement.
  select s.organization_id
  into target_organization_id
  from public.gmail_reply_sync_state s
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
  for update;

  if target_organization_id is null then
    return false;
  end if;

  insert into public.gmail_reply_sync_threads (
    connection_id,
    organization_id,
    gmail_thread_id,
    queued_at,
    processed_at
  )
  select
    target_connection_id,
    target_organization_id,
    ids.gmail_thread_id,
    now(),
    null
  from (
    select distinct btrim(value) as gmail_thread_id
    from unnest(coalesce(target_thread_ids, array[]::text[])) as value
    where nullif(btrim(value), '') is not null
  ) ids
  on conflict (connection_id, gmail_thread_id)
  do update set
    queued_at = excluded.queued_at,
    processed_at = null;

  update public.gmail_reply_sync_state s
  set
    history_page_token = target_next_page_token,
    -- Preserve the first page's history boundary across pagination.
    -- Replaying later changes is safe because replies are deduplicated.
    history_target_id = coalesce(
      s.history_target_id,
      target_history_id
    ),
    history_pages_complete = target_next_page_token is null,
    updated_at = now()
  where s.connection_id = target_connection_id;

  return true;
end;
$$;

revoke all on function public.enqueue_gmail_reply_history_page(
  uuid, uuid, text[], text, text
) from PUBLIC, anon, authenticated;

grant execute on function public.enqueue_gmail_reply_history_page(
  uuid, uuid, text[], text, text
) to service_role;

-- Return a bounded batch of pending Gmail threads.
create or replace function public.list_pending_gmail_reply_threads(
  target_connection_id uuid,
  target_lease_id uuid,
  target_limit integer default 10
)
returns table (gmail_thread_id text, queued_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_limit not between 1 and 25 then
    raise exception 'Invalid batch size';
  end if;

  return query
  select q.gmail_thread_id, q.queued_at
  from public.gmail_reply_sync_threads q
  join public.gmail_reply_sync_state s
    on s.connection_id = q.connection_id
  where q.connection_id = target_connection_id
    and q.processed_at is null
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
  order by q.queued_at, q.gmail_thread_id
  limit target_limit;
end;
$$;

revoke all on function public.list_pending_gmail_reply_threads(
  uuid, uuid, integer
) from PUBLIC, anon, authenticated;

grant execute on function public.list_pending_gmail_reply_threads(
  uuid, uuid, integer
) to service_role;


-- Acknowledge a thread only after successful reply processing.
-- The queued_at comparison prevents acknowledging a newer event
-- that arrived while the thread was being processed.
create or replace function public.complete_gmail_reply_thread(
  target_connection_id uuid,
  target_lease_id uuid,
  target_thread_id text,
  target_queued_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  update public.gmail_reply_sync_threads q
  set processed_at = now()
  where q.connection_id = target_connection_id
    and q.gmail_thread_id = target_thread_id
    and q.queued_at = target_queued_at
    and q.processed_at is null
    and exists (
      select 1
      from public.gmail_reply_sync_state s
      where s.connection_id = q.connection_id
        and s.sync_lease_id = target_lease_id
        and s.sync_lease_expires_at > now()
        and s.sync_status = 'syncing'
    );

  return found;
end;
$$;

revoke all on function public.complete_gmail_reply_thread(
  uuid, uuid, text, timestamptz
) from PUBLIC, anon, authenticated;

grant execute on function public.complete_gmail_reply_thread(
  uuid, uuid, text, timestamptz
) to service_role;

-- Establish the incremental history cursor once per synchronization cycle.
-- A resumed worker must retain the original cursor.
create or replace function public.initialize_gmail_history_sync(
  target_connection_id uuid,
  target_lease_id uuid,
  target_start_history_id text
)
returns table (
  start_history_id text,
  page_token text,
  pages_complete boolean,
  target_history_id text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if nullif(btrim(target_start_history_id), '') is null then
    raise exception 'Missing Gmail history cursor';
  end if;

  return query
  update public.gmail_reply_sync_state s
  set
    history_start_id = coalesce(
      s.history_start_id,
      target_start_history_id
    ),
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing'
  returning
    s.history_start_id,
    s.history_page_token,
    s.history_pages_complete,
    s.history_target_id;
end;
$$;

revoke all on function public.initialize_gmail_history_sync(
  uuid, uuid, text
) from PUBLIC, anon, authenticated;

grant execute on function public.initialize_gmail_history_sync(
  uuid, uuid, text
) to service_role;

-- Switch an expired incremental history cursor to full-scan recovery.
-- Preserve queued threads so previously discovered replies are not lost.
create or replace function public.begin_gmail_history_recovery(
  target_connection_id uuid,
  target_lease_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  update public.gmail_reply_sync_state s
  set
    last_history_id = null,
    history_start_id = null,
    history_page_token = null,
    history_target_id = null,
    history_pages_complete = false,
    scan_checkpoint_thread_id = null,
    scan_checkpoint_started_at = null,
    scan_checkpoint_history_id = null,
    sync_status = 'recovery_required',
    sync_lease_id = null,
    sync_lease_expires_at = null,
    last_error_code = 'GMAIL_HISTORY_EXPIRED',
    updated_at = now()
  where s.connection_id = target_connection_id
    and s.sync_lease_id = target_lease_id
    and s.sync_lease_expires_at > now()
    and s.sync_status = 'syncing';

  return found;
end;
$$;

revoke all on function public.begin_gmail_history_recovery(
  uuid, uuid
) from PUBLIC, anon, authenticated;

grant execute on function public.begin_gmail_history_recovery(
  uuid, uuid
) to service_role;
