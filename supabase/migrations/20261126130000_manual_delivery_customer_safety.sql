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
  join public.customers cu
    on cu.id = i.customer_id
    and cu.organization_id = i.organization_id
  where cc.id = target_case_id
    and cc.organization_id = target_organization_id
  for update of cc, i, cu;

  if not found then
    raise exception 'Collection case not found';
  end if;

  -- Prevent overlapping or uncertain deliveries for the same customer.
  if exists (
    select 1
    from public.collection_message_deliveries d
    join public.collection_cases existing_case
      on existing_case.id = d.case_id
      and existing_case.organization_id = d.organization_id
    join public.invoices existing_invoice
      on existing_invoice.id = existing_case.invoice_id
      and existing_invoice.organization_id = d.organization_id
    join public.collection_cases target_case
      on target_case.id = target_case_id
      and target_case.organization_id = target_organization_id
    join public.invoices target_invoice
      on target_invoice.id = target_case.invoice_id
      and target_invoice.organization_id = target_organization_id
    where d.organization_id = target_organization_id
      and existing_invoice.customer_id = target_invoice.customer_id
      and d.status in ('sending', 'unknown')
  ) then
    raise exception 'Previous email delivery requires verification';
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

