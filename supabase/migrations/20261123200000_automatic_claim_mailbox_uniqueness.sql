-- Require an unambiguous sender for automatic delivery.
-- No Gmail API calls or automatic sending.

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
  where cc.id = target_case_id
  for update of cc, i;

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
      and md.status in ('failed', 'unknown')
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
