-- Audited acknowledgement of confirmed pre-submission failures.
-- Original delivery records and drafts remain unchanged.
-- Does not authorize or activate automatic sending.

create table public.collection_delivery_failure_acknowledgements (
  delivery_id uuid primary key
    references public.collection_message_deliveries(id),
  organization_id uuid not null
    references public.organizations(id),
  acknowledged_by uuid not null,
  acknowledged_at timestamptz not null default now()
);

alter table public.collection_delivery_failure_acknowledgements
  enable row level security;

revoke all on public.collection_delivery_failure_acknowledgements
  from public, anon, authenticated;

grant select on public.collection_delivery_failure_acknowledgements
  to authenticated, service_role;

create policy "Members can read failure acknowledgements"
on public.collection_delivery_failure_acknowledgements
for select to authenticated
using (
  exists (
    select 1
    from public.organization_members m
    where m.organization_id =
      collection_delivery_failure_acknowledgements.organization_id
      and m.user_id = (select auth.uid())
  )
);

create or replace function public.acknowledge_automatic_delivery_failure(
  target_organization_id uuid,
  target_delivery_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  actor_id uuid := auth.uid();
  affected integer;
begin
  if actor_id is null or not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = actor_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized';
  end if;

  perform 1
  from public.collection_message_deliveries d
  where d.id = target_delivery_id
    and d.organization_id = target_organization_id
    and d.origin = 'automatic'
    and d.status = 'failed'
    and d.error_code = 'preparation_failed'
    and d.completed_at is not null
    and d.gmail_message_id is null
    and d.gmail_thread_id is null
  for update;

  if not found then
    raise exception 'Delivery is not eligible for recovery';
  end if;

  insert into public.collection_delivery_failure_acknowledgements (
    delivery_id,
    organization_id,
    acknowledged_by
  )
  values (
    target_delivery_id,
    target_organization_id,
    actor_id
  )
  on conflict (delivery_id) do nothing;

  get diagnostics affected = row_count;

  return affected = 1;
end;
$function$;

revoke all on function
  public.acknowledge_automatic_delivery_failure(uuid, uuid)
  from public, anon, authenticated;

grant execute on function
  public.acknowledge_automatic_delivery_failure(uuid, uuid)
  to authenticated;

-- Lock customer records during automatic draft preparation and claim.
-- Automatic sending remains disabled.

create or replace function public.prepare_automatic_collection_message(
  target_case_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  case_record record;
  selected_tone text;
  message_subject text;
  message_body text;
  prepared_draft_id uuid;
  preflight_eligible boolean;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  -- Serialize preparation with case and invoice updates.
  select
    cc.id as case_id,
    cc.organization_id,
    i.id as invoice_id,
    i.customer_id,
    lower(btrim(cu.email)) as recipient_email,
    i.invoice_number,
    i.currency,
    i.outstanding_amount,
    i.due_date,
    cu.name as customer_name
  into case_record
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
   and i.organization_id = cc.organization_id
  join public.customers cu
    on cu.id = i.customer_id
   and cu.organization_id = i.organization_id
  where cc.id = target_case_id
  for update of cc, i, cu;

  if not found then
    raise exception 'Collection case not found';
  end if;

  select p.eligible
  into preflight_eligible
  from public.preview_automatic_delivery_preflight(target_case_id) p;

  if preflight_eligible is distinct from true then
    raise exception 'Automatic delivery preflight failed';
  end if;

  if exists (
    select 1
    from public.customer_email_replies r
    where r.organization_id = case_record.organization_id
      and r.case_id = target_case_id
      and r.review_status = 'pending'
  ) then
    raise exception 'Customer reply requires review';
  end if;

  -- Prevent another preparation while an automatic draft is
  -- awaiting delivery. Completed attempts do not permanently
  -- prevent future follow-ups.
  if exists (
    select 1
    from public.collection_message_drafts d
    where d.organization_id = case_record.organization_id
      and d.case_id = target_case_id
      and d.origin = 'automatic'
      and not exists (
        select 1
        from public.collection_message_deliveries md
        where md.draft_id = d.id
          and md.organization_id = d.organization_id
          and md.case_id = d.case_id
      )
  ) then
    raise exception 'Automatic message already awaiting delivery';
  end if;

  -- Failed deliveries require explicit recovery before another attempt.
  if exists (
    select 1
    from public.collection_message_deliveries md
    where md.organization_id = case_record.organization_id
      and md.case_id = target_case_id
      and md.origin = 'automatic'
      and (
        md.status = 'failed'
        and not exists (
          select 1
          from public.collection_delivery_failure_acknowledgements ack
          where ack.delivery_id = md.id
            and ack.organization_id = md.organization_id
        )
      )
  ) then
    raise exception 'Previous automatic delivery requires recovery';
  end if;

  select coalesce(p.tone, 'professional')
  into selected_tone
  from public.collection_preferences p
  where p.organization_id = case_record.organization_id;

  selected_tone := coalesce(selected_tone, 'professional');

  -- Use invoice facts from the accounting system.
  -- Never insert customer-defined instructions into outgoing text.
  if case_record.invoice_number is null
     or btrim(case_record.invoice_number) = ''
     or case_record.currency is null
     or btrim(case_record.currency) = ''
  then
    raise exception 'Invoice identification or currency missing';
  end if;

  message_subject :=
    'Payment follow-up: invoice ' || case_record.invoice_number;

  message_body :=
    'Hello,' || E'\n\n' ||
    case selected_tone
      when 'friendly' then
        'Just a friendly reminder about the following outstanding invoice:'
      when 'firm' then
        'Our records show that the following invoice is overdue:'
      else
        'We are following up regarding the following overdue invoice:'
    end ||
    E'\n\n' ||
    'Invoice: ' || case_record.invoice_number || E'\n' ||
    'Outstanding balance: ' ||
      case_record.currency || ' ' ||
      to_char(case_record.outstanding_amount, 'FM999999999999990.00') ||
      E'\n' ||
    'Due date: ' || to_char(case_record.due_date, 'YYYY-MM-DD') ||
    E'\n\n' ||
    case selected_tone
      when 'friendly' then
        'Could you please let us know when payment can be expected?'
      when 'firm' then
        'Please confirm the expected payment date.'
      else
        'Please advise when payment is scheduled.'
    end ||
    E'\n\nThank you.';

  insert into public.collection_message_drafts (
    organization_id,
    case_id,
    subject,
    body,
    status,
    origin,
    created_by,
    approved_by,
    approved_at
  )
  values (
    case_record.organization_id,
    target_case_id,
    message_subject,
    message_body,
    'draft',
    'automatic',
    null,
    null,
    null
  )
  returning id into prepared_draft_id;

  -- Snapshot is inserted in the same transaction as the draft.
  insert into public.collection_automatic_draft_snapshots (
    draft_id,
    organization_id,
    invoice_id,
    customer_id,
    invoice_number,
    outstanding_amount,
    currency,
    due_date,
    recipient_email
  )
  values (
    prepared_draft_id,
    case_record.organization_id,
    case_record.invoice_id,
    case_record.customer_id,
    case_record.invoice_number,
    case_record.outstanding_amount,
    case_record.currency,
    case_record.due_date,
    case_record.recipient_email
  );

  return prepared_draft_id;
end;
$function$;

create or replace function public.claim_automatic_collection_message_delivery(
  target_case_id uuid,
  target_draft_id uuid,
  target_connection_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_organization_id uuid;
  v_invoice_id uuid;
  v_sender text;
  v_recipient text;
  v_delivery_id uuid;
  v_eligible boolean;
  v_reasons text[];
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  -- Serialize claims and accounting changes for this case.
  select cc.organization_id, i.id
    into v_organization_id, v_invoice_id
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
   and i.organization_id = cc.organization_id
  join public.customers cu
    on cu.id = i.customer_id
   and cu.organization_id = i.organization_id
  where cc.id = target_case_id
  for update of cc, i, cu;

  if not found then
    raise exception 'Collection case not found';
  end if;

  -- Serialize claims and edits involving the selected draft.
  perform 1
  from public.collection_message_drafts d
  where d.id = target_draft_id
    and d.organization_id = v_organization_id
    and d.case_id = target_case_id
  for update;

  if not found then
    raise exception 'Message draft not found';
  end if;

  if not exists (
    select 1
    from public.collection_message_drafts d
    where d.id = target_draft_id
      and d.organization_id = v_organization_id
      and d.case_id = target_case_id
      and d.origin = 'automatic'
      and d.status = 'draft'
      and d.created_by is null
      and d.approved_by is null
      and d.approved_at is null
      and length(trim(d.subject)) > 0
      and length(trim(d.body)) > 0
  ) then
    raise exception 'Invalid automatic message draft';
  end if;

  -- Reject drafts prepared against an older invoice/customer state.
  if not exists (
    select 1
    from public.collection_automatic_draft_snapshots s
    join public.invoices i
      on i.id = s.invoice_id
     and i.organization_id = s.organization_id
    join public.customers cu
      on cu.id = i.customer_id
     and cu.organization_id = i.organization_id
    where s.draft_id = target_draft_id
      and s.organization_id = v_organization_id
      and s.invoice_id = v_invoice_id
      and s.customer_id = i.customer_id
      and s.invoice_number = i.invoice_number
      and s.outstanding_amount = i.outstanding_amount
      and s.currency = i.currency
      and s.due_date = i.due_date
      and s.recipient_email = lower(btrim(cu.email))
  ) then
    raise exception 'Automatic draft invoice snapshot is stale or missing';
  end if;

  select p.eligible, p.reasons
    into v_eligible, v_reasons
  from public.preview_automatic_delivery_preflight(target_case_id) p;

  if v_eligible is distinct from true then
    raise exception 'Automatic delivery preflight failed: %',
      array_to_string(coalesce(v_reasons, array[]::text[]), ', ');
  end if;

  -- Preserve the manual claim's pending-reply safeguard.
  if exists (
    select 1
    from public.customer_email_replies r
    where r.organization_id = v_organization_id
      and r.case_id = target_case_id
      and r.review_status = 'pending'
  ) then
    raise exception 'Customer reply awaiting review';
  end if;

  -- Never claim a second delivery for the same draft.
  if exists (
    select 1
    from public.collection_message_deliveries md
    where md.draft_id = target_draft_id
  ) then
    raise exception 'Message draft already claimed';
  end if;

  -- Never retry an automatic delivery with an uncertain outcome.
  if exists (
    select 1
    from public.collection_message_deliveries md
    where md.organization_id = v_organization_id
      and md.case_id = target_case_id
      and md.origin = 'automatic'
      and (md.status = 'unknown' or (
        md.status = 'failed'
        and not exists (
          select 1
          from public.collection_delivery_failure_acknowledgements ack
          where ack.delivery_id = md.id
            and ack.organization_id = md.organization_id
        )
      ))
  ) then
    raise exception 'Previous automatic delivery requires review';
  end if;

  -- Automatic delivery requires exactly one eligible Google mailbox.
  -- Do not silently choose a sender when multiple accounts qualify.
  if (
    select count(*)
    from public.company_email_connections c
    join public.gmail_reply_sync_state gs
      on gs.connection_id = c.id
     and gs.organization_id = c.organization_id
    where c.organization_id = v_organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and gs.sync_status = 'healthy'
      and gs.last_success_at >= now() - interval '15 minutes'
      and length(lower(trim(c.email_address))) between 3 and 320
      and lower(trim(c.email_address)) ~
        '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  ) > 1 then
    raise exception 'Multiple eligible Google mailboxes';
  end if;

  select lower(trim(c.email_address))
    into v_sender
  from public.company_email_connections c
  where c.id = target_connection_id
    and c.organization_id = v_organization_id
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

  if v_sender is null or length(v_sender) not between 3 and 320
     or v_sender !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  then
    raise exception 'Selected Google mailbox unavailable';
  end if;

  select lower(trim(cu.email))
    into v_recipient
  from public.invoices i
  join public.customers cu
    on cu.id = i.customer_id
   and cu.organization_id = i.organization_id
  where i.id = v_invoice_id
    and i.organization_id = v_organization_id;

  if v_recipient is null
     or length(v_recipient) not between 3 and 320
     or v_recipient !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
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
    status,
    requested_by,
    origin
  )
  values (
    v_organization_id,
    target_case_id,
    target_draft_id,
    target_connection_id,
    v_sender,
    v_recipient,
    'sending',
    null,
    'automatic'
  )
  returning id into v_delivery_id;

  return v_delivery_id;
end;
$function$;

-- Final read-only validation after claim, before Gmail submission.
-- Does not authorize activation or send email.
create or replace function public.validate_claimed_automatic_delivery(
  target_delivery_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  r record;
  v_reasons text[];
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  select md.id, md.organization_id, md.case_id, md.draft_id,
         md.connection_id, md.sender_email, md.recipient_email,
         cc.status as case_status, cc.next_follow_up_at,
         cc.last_contact_at, cc.invoice_id,
         i.status as invoice_status, i.outstanding_amount,
         i.invoice_number, i.currency, i.due_date,
         i.customer_id, cu.email as customer_email,
         d.subject, d.body
  into r
  from public.collection_message_deliveries md
  join public.collection_cases cc
    on cc.id = md.case_id
   and cc.organization_id = md.organization_id
  join public.invoices i
    on i.id = cc.invoice_id
   and i.organization_id = cc.organization_id
  join public.customers cu
    on cu.id = i.customer_id
   and cu.organization_id = i.organization_id
  join public.collection_message_drafts d
    on d.id = md.draft_id
   and d.case_id = md.case_id
   and d.organization_id = md.organization_id
  where md.id = target_delivery_id
    and md.origin = 'automatic'
    and md.status = 'sending'
    and md.requested_by is null
    and md.gmail_message_id is null
    and d.origin = 'automatic'
    and d.status = 'draft'
    and d.created_by is null
    and d.approved_by is null
    and d.approved_at is null;

  if not found then
    return false;
  end if;

  if r.invoice_status is distinct from 'open'
     or r.outstanding_amount <= 0
     or r.due_date >= (now() at time zone 'UTC')::date
     or r.case_status not in
       ('not_contacted', 'follow_up_due', 'awaiting_reply')
     or r.next_follow_up_at > now()
     or length(btrim(r.subject)) = 0
     or length(btrim(r.body)) = 0
     or length(r.recipient_email) not between 3 and 320
     or r.recipient_email !~
       '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
     or length(r.sender_email) not between 3 and 320
     or r.sender_email !~
       '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  then
    return false;
  end if;

  if not exists (
    select 1
    from public.collection_automatic_draft_snapshots s
    where s.draft_id = r.draft_id
      and s.organization_id = r.organization_id
      and s.invoice_id = r.invoice_id
      and s.customer_id = r.customer_id
      and s.invoice_number = r.invoice_number
      and s.outstanding_amount = r.outstanding_amount
      and s.currency = r.currency
      and s.due_date = r.due_date
      and s.recipient_email = lower(btrim(r.customer_email))
      and s.recipient_email = r.recipient_email
  ) then
    return false;
  end if;

  if not exists (
    select 1
    from public.collection_automation_settings s
    where s.organization_id = r.organization_id
      and s.enabled = true
  ) then
    return false;
  end if;

  if exists (
    select 1 from public.invoice_disputes x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.status in ('open', 'under_review')
  ) or exists (
    select 1 from public.payment_commitments x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.status = 'pending'
  ) or exists (
    select 1 from public.customer_email_replies x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.review_status = 'pending'
  ) or exists (
    select 1 from public.collection_activities x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.activity_type = 'customer_reply'
      and x.occurred_at >=
        coalesce(r.last_contact_at, '-infinity'::timestamptz)
  ) then
    return false;
  end if;

  -- The worker's own sending record is expected; any other
  -- uncertain delivery must still block submission.
  if exists (
    select 1
    from public.collection_message_deliveries x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.id <> target_delivery_id
      and (
        x.status in ('sending', 'unknown')
        or (x.origin = 'automatic' and (
        x.status = 'failed'
        and not exists (
          select 1
          from public.collection_delivery_failure_acknowledgements ack
          where ack.delivery_id = x.id
            and ack.organization_id = x.organization_id
        )
      ))
      )
  ) then
    return false;
  end if;

  -- Reuse preflight for its remaining safeguards, excluding only
  -- the worker's own expected 'uncertain_delivery' reason.
  select p.reasons
  into v_reasons
  from public.preview_automatic_delivery_preflight(r.case_id) p;

  if v_reasons is null
     or exists (
       select 1
       from unnest(v_reasons) reason
       where reason <> 'uncertain_delivery'
     )
     or not ('uncertain_delivery' = any(v_reasons))
  then
    return false;
  end if;

  -- Exactly one healthy eligible sender, matching the claim.
  if (
    select count(*)
    from public.company_email_connections c
    join public.gmail_reply_sync_state gs
      on gs.connection_id = c.id
     and gs.organization_id = c.organization_id
    where c.organization_id = r.organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and gs.sync_status = 'healthy'
      and gs.last_success_at >= now() - interval '15 minutes'
      and lower(btrim(c.email_address)) ~
        '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  ) <> 1 then
    return false;
  end if;

  if not exists (
    select 1
    from public.company_email_connections c
    join public.gmail_reply_sync_state gs
      on gs.connection_id = c.id
     and gs.organization_id = c.organization_id
    where c.id = r.connection_id
      and c.organization_id = r.organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and lower(btrim(c.email_address)) = r.sender_email
      and gs.sync_status = 'healthy'
      and gs.last_success_at >= now() - interval '15 minutes'
  ) then
    return false;
  end if;

  return true;
end;
$function$;

revoke all on function public.validate_claimed_automatic_delivery(uuid)
  from public, anon, authenticated;

grant execute on function public.validate_claimed_automatic_delivery(uuid)
  to service_role;

-- Enforce invoice-level accounting freshness in the automation queue.
-- Preserve existing queue inspection history and delivery safeguards.

-- Align queue mailbox eligibility with automatic delivery claims.
-- Reject ambiguous mailbox configurations and missing authorization.
-- Does not activate automatic sending.

-- Filter automatic queue candidates before preparation or claim.
-- No messages are sent and automation remains opt-in.

-- Enforce conservative follow-up intervals in the dry-run queue.
-- This does not activate automation, authorize messages, or send email.
-- Gentle: 14 days; recommended: 7 days; persistent: 3 days.
-- A future delivery claim must independently recheck these conditions.
-- Fix the email pattern in the queue refresh. A bracketed dot avoids
-- ambiguous backslash escaping in PostgreSQL regular expressions.
create or replace function public.refresh_collection_automation_queue()
returns table (candidates integer, blocked integer)
language plpgsql security definer set search_path = ''
as $$
declare candidate_count integer; blocked_count integer;
begin
  if (select auth.role()) is distinct from 'service_role' then raise exception 'Not authorized'; end if;
  perform pg_advisory_xact_lock(hashtext('recensa-automation-queue-refresh'));
  update public.collection_automation_queue set state='blocked',last_checked_at=now()
    where state <> 'blocked';
  insert into public.collection_automation_queue
    (case_id,organization_id,queued_at,last_checked_at,state)
  select cc.id,cc.organization_id,now(),now(),'candidate'
  from public.collection_cases cc
  join public.invoices i on i.id=cc.invoice_id and i.organization_id=cc.organization_id
  join public.customers cu on cu.id=i.customer_id and cu.organization_id=i.organization_id
  where exists (
    select 1 from public.collection_automation_settings s
    where s.organization_id=cc.organization_id and s.enabled=true
  )
    and cc.status in ('not_contacted','follow_up_due','awaiting_reply')
    and i.status='open' and i.outstanding_amount>0
    and i.due_date < (now() at time zone 'UTC')::date
    and (cc.next_follow_up_at is null or cc.next_follow_up_at<=now())
    and cu.email is not null and length(trim(cu.email)) between 3 and 320
    and trim(cu.email) ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
    and not exists (select 1 from public.invoice_disputes d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.status in ('open','under_review'))
    and not exists (select 1 from public.payment_commitments p
      where p.organization_id=cc.organization_id and p.case_id=cc.id
        and p.status='pending')
    -- A conservative minimum interval between any two contacts, including manual ones.
    -- Defaults to seven days until the organization chooses a cadence.
    and (cc.last_contact_at is null or cc.last_contact_at <= now() -
      case coalesce((select p.frequency from public.collection_preferences p
                      where p.organization_id=cc.organization_id), 'recommended')
        when 'gentle' then interval '14 days'
        when 'persistent' then interval '3 days'
        else interval '7 days'
      end)
    -- Never schedule another message while a previously delivered reminder is
    -- newer than the minimum cadence, even if last_contact_at was not updated.
    and not exists (
      select 1 from public.collection_message_deliveries delivered
      where delivered.organization_id=cc.organization_id and delivered.case_id=cc.id
        and delivered.status='sent'
        and delivered.completed_at > now() -
          case coalesce((select p.frequency from public.collection_preferences p
                          where p.organization_id=cc.organization_id), 'recommended')
            when 'gentle' then interval '14 days'
            when 'persistent' then interval '3 days'
            else interval '7 days'
          end
    )
    and not exists (select 1 from public.collection_message_deliveries d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.status in ('sending','unknown'))
    and not exists (
      select 1 from public.collection_message_deliveries d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.origin='automatic' and (
        d.status = 'failed'
        and not exists (
          select 1
          from public.collection_delivery_failure_acknowledgements ack
          where ack.delivery_id = d.id
            and ack.organization_id = d.organization_id
        )
      )
    )
    and not exists (
      select 1 from public.customer_email_replies r
      where r.organization_id=cc.organization_id and r.case_id=cc.id
        and r.review_status='pending'
    )
    and not exists (select 1 from public.collection_activities a
      where a.organization_id=cc.organization_id and a.case_id=cc.id
        and a.activity_type='customer_reply'
        and a.occurred_at>=coalesce(cc.last_contact_at,'-infinity'::timestamptz))
    -- Require this invoice to be present in the latest successful
    -- accounting snapshot, not merely a recently synced connection.
    and exists (
      select 1
      from public.accounting_invoice_mappings m
      join public.accounting_connections a
        on a.id = m.connection_id
        and a.organization_id = m.organization_id
      where m.invoice_id = i.id
        and m.organization_id = cc.organization_id
        and a.provider = 'quickbooks'
        and a.status = 'connected'
        and a.last_sync_error is null
        and a.last_sync_completed_at >= now() - interval '1 hour'
        and a.last_sync_completed_at <= now()
        and m.last_synced_at = a.last_sync_completed_at
    )
    -- Require exactly one connected, read-enabled Gmail mailbox.
    and (
      select count(*)
      from public.company_email_connections c
      where c.organization_id=cc.organization_id
        and c.provider='google'
        and c.status='connected'
        and c.gmail_read_enabled=true
    ) = 1
    and exists (select 1 from public.company_email_connections c
      join public.gmail_reply_sync_state s on s.connection_id=c.id
      where c.organization_id=cc.organization_id
        and c.provider='google' and c.status='connected'
        and c.gmail_read_enabled=true and s.sync_status='healthy'
        and s.last_success_at>=now()-interval '15 minutes')
  on conflict (case_id) do update
    set state='candidate',last_checked_at=now();
  select count(*)::integer into candidate_count from public.collection_automation_queue
    where state='candidate';
  select count(*)::integer into blocked_count from public.collection_automation_queue
    where state='blocked';
  return query select candidate_count,blocked_count;
end;
$$;



revoke all on function public.refresh_collection_automation_queue()
from public, anon, authenticated;

grant execute on function public.refresh_collection_automation_queue()
to service_role;
