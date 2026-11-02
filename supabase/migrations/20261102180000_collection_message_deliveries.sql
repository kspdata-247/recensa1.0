-- Recensa: controlled delivery of approved collection messages.
-- No automatic sending. One delivery attempt per draft.

create table public.collection_message_deliveries (
  id uuid primary key default gen_random_uuid(),

  organization_id uuid not null
    references public.organizations(id) on delete cascade,

  case_id uuid not null,

  draft_id uuid not null unique
    references public.collection_message_drafts(id),

  connection_id uuid not null
    references public.company_email_connections(id),

  sender_email text not null,
  recipient_email text not null,

  status text not null default 'sending'
    check (status in ('sending', 'sent', 'failed', 'unknown')),

  gmail_message_id text,
  error_code text,

  requested_by uuid not null references auth.users(id),
  requested_at timestamptz not null default now(),
  completed_at timestamptz,

  constraint delivery_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id)
);

create index collection_message_deliveries_case_idx
  on public.collection_message_deliveries
  (organization_id, case_id, requested_at desc);

alter table public.collection_message_deliveries
  enable row level security;

create policy collection_message_deliveries_select
on public.collection_message_deliveries
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.collection_message_deliveries
to authenticated;

-- Claim a delivery before calling Gmail.
-- The unique draft constraint prevents concurrent duplicate sends.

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
  ) then
    raise exception 'Approved message is not eligible for sending';
  end if;

  select c.email_address into sender_address
  from public.company_email_connections c
  where c.id = target_connection_id
    and c.organization_id = target_organization_id
    and c.provider = 'google'
    and c.status = 'connected';

  if sender_address is null then
    raise exception 'Connected Google mailbox not found';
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

-- Delivery completion is restricted to the server's service role.

create or replace function public.complete_collection_message_delivery(
  target_delivery_id uuid,
  target_status text,
  target_gmail_message_id text default null,
  target_error_code text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) <> 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_status not in ('sent', 'failed', 'unknown') then
    raise exception 'Invalid delivery status';
  end if;

  update public.collection_message_deliveries
  set status = target_status,
      gmail_message_id = case
        when target_status = 'sent'
        then target_gmail_message_id
        else null
      end,
      error_code = left(target_error_code, 100),
      completed_at = now()
  where id = target_delivery_id
    and status = 'sending';

  if not found then
    raise exception 'Delivery not found or already finalized';
  end if;
end;
$$;

revoke all on function public.complete_collection_message_delivery(
  uuid, text, text, text
) from public, anon, authenticated;

grant execute on function public.complete_collection_message_delivery(
  uuid, text, text, text
) to service_role;

-- Prevent modifying or deleting a message after sending has been claimed.
-- This also prevents resetting approval by editing a sent message.

create or replace function public.protect_delivered_message_draft()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.collection_message_deliveries d
    where d.draft_id = old.id
  ) then
    raise exception 'Message has a delivery record and cannot be modified';
  end if;

  return old;
end;
$$;

create trigger protect_delivered_message_draft
before update or delete on public.collection_message_drafts
for each row
execute function public.protect_delivered_message_draft();
