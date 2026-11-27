-- Preserve original delivery outcomes when Gmail confirms submission.
-- Reconciliation never sends email.

-- Prevent duplicate Gmail message associations across concurrent transactions.
create unique index collection_deliveries_unique_gmail_message_idx
  on public.collection_message_deliveries
  (connection_id, gmail_message_id)
  where gmail_message_id is not null;

create table public.collection_delivery_reconciliations (
  delivery_id uuid primary key
    references public.collection_message_deliveries(id),
  organization_id uuid not null,
  previous_status text not null
    check (previous_status in ('sending', 'unknown')),
  previous_error_code text,
  previous_completed_at timestamptz,
  previous_gmail_message_id text,
  previous_gmail_thread_id text,
  verified_gmail_message_id text not null,
  verified_gmail_thread_id text not null,
  verified_sent_at timestamptz not null,
  reconciled_at timestamptz not null default now()
);

alter table public.collection_delivery_reconciliations
  enable row level security;

revoke all on public.collection_delivery_reconciliations
  from public, anon, authenticated;

grant select on public.collection_delivery_reconciliations
  to service_role;

create function public.reconcile_verified_collection_delivery(
  target_delivery_id uuid,
  target_organization_id uuid,
  target_connection_id uuid,
  target_gmail_message_id text,
  target_gmail_thread_id text,
  target_sent_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery record;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  if nullif(trim(target_gmail_message_id), '') is null
     or nullif(trim(target_gmail_thread_id), '') is null
     or target_sent_at is null then
    raise exception 'Missing verification evidence';
  end if;

  select d.*
  into delivery
  from public.collection_message_deliveries d
  where d.id = target_delivery_id
    and d.organization_id = target_organization_id
    and d.connection_id = target_connection_id
  for update;

  if not found then
    raise exception 'Delivery not found';
  end if;

  if delivery.status not in ('sending', 'unknown') then
    return false;
  end if;

  if delivery.requested_at > now() - interval '10 minutes' then
    raise exception 'Delivery is too recent';
  end if;

  if target_sent_at < delivery.requested_at
     or target_sent_at > now() then
    raise exception 'Invalid verified timestamp';
  end if;

  if delivery.gmail_message_id is not null
     and delivery.gmail_message_id <> target_gmail_message_id then
    raise exception 'Conflicting Gmail message evidence';
  end if;

  if delivery.gmail_thread_id is not null
     and delivery.gmail_thread_id <> target_gmail_thread_id then
    raise exception 'Conflicting Gmail thread evidence';
  end if;

  if exists (
    select 1
    from public.collection_message_deliveries d
    where d.connection_id = target_connection_id
      and d.gmail_message_id = target_gmail_message_id
      and d.id <> target_delivery_id
  ) then
    raise exception 'Gmail message already associated with another delivery';
  end if;

  insert into public.collection_delivery_reconciliations (
    delivery_id,
    organization_id,
    previous_status,
    previous_error_code,
    previous_completed_at,
    previous_gmail_message_id,
    previous_gmail_thread_id,
    verified_gmail_message_id,
    verified_gmail_thread_id,
    verified_sent_at
  )
  values (
    delivery.id,
    delivery.organization_id,
    delivery.status,
    delivery.error_code,
    delivery.completed_at,
    delivery.gmail_message_id,
    delivery.gmail_thread_id,
    target_gmail_message_id,
    target_gmail_thread_id,
    target_sent_at
  );

  update public.collection_message_deliveries
  set status = 'sent',
      gmail_message_id = target_gmail_message_id,
      gmail_thread_id = target_gmail_thread_id,
      error_code = null,
      completed_at = target_sent_at
  where id = delivery.id;

  update public.collection_cases
  set last_contact_at = greatest(last_contact_at, target_sent_at),
      status = case
        when status in ('not_contacted', 'follow_up_due')
          and (
            last_contact_at is null
            or last_contact_at <= target_sent_at
          )
        then 'awaiting_reply'
        else status
      end,
      updated_at = now()
  where id = delivery.case_id
    and organization_id = delivery.organization_id
    and status not in ('disputed', 'resolved', 'payment_promised');

  insert into public.collection_activities (
    organization_id,
    case_id,
    activity_type,
    content,
    created_by
  )
  values (
    delivery.organization_id,
    delivery.case_id,
    'status_change',
    'Previous email delivery verified through Gmail.',
    delivery.requested_by
  );

  return true;
end;
$$;

revoke all on function public.reconcile_verified_collection_delivery(
  uuid, uuid, uuid, text, text, timestamptz
) from public, anon, authenticated;

grant execute on function public.reconcile_verified_collection_delivery(
  uuid, uuid, uuid, text, text, timestamptz
) to service_role;
