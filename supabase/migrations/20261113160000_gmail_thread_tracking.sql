-- Preserve Gmail thread IDs for incoming reply matching.
-- Existing deliveries remain valid; no automatic sending.

alter table public.collection_message_deliveries
  add column gmail_thread_id text;

create index collection_message_deliveries_thread_idx
  on public.collection_message_deliveries
  (connection_id, gmail_thread_id)
  where gmail_thread_id is not null;

-- Record confirmed email contact as part of delivery completion.
-- Preserve Gmail evidence and existing follow-up schedules.

drop function if exists public.complete_collection_message_delivery(
  uuid, text, text, text
);

create function public.complete_collection_message_delivery(
  target_delivery_id uuid,
  target_status text,
  target_gmail_message_id text default null,
  target_error_code text default null,
  target_gmail_thread_id text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  completed_delivery record;
begin
  if (select auth.role()) <> 'service_role' then
    raise exception 'Not authorized';
  end if;

  if target_status not in ('sent', 'failed', 'unknown') then
    raise exception 'Invalid delivery status';
  end if;

  if target_status = 'sent'
     and nullif(trim(target_gmail_message_id), '') is null then
    raise exception 'Sent delivery requires Gmail message ID';
  end if;

  update public.collection_message_deliveries
  set status = target_status,
      gmail_message_id = case
        when target_status in ('sent', 'unknown')
        then target_gmail_message_id
        else null
      end,
      error_code = left(target_error_code, 100),
      gmail_thread_id = case
        when target_status in ('sent', 'unknown')
        then target_gmail_thread_id
        else null
      end,
      completed_at = now()
  where id = target_delivery_id
    and status = 'sending'
  returning organization_id, case_id, requested_by,
            recipient_email, completed_at
  into completed_delivery;

  if not found then
    raise exception 'Delivery not found or already finalized';
  end if;

  if target_status = 'sent' then
    update public.collection_cases
    set last_contact_at = completed_delivery.completed_at,
        status = case
          when status in ('not_contacted', 'follow_up_due')
          then 'awaiting_reply'
          else status
        end,
        updated_at = now()
    where id = completed_delivery.case_id
      and organization_id = completed_delivery.organization_id
      and status not in ('disputed', 'resolved', 'payment_promised');

    insert into public.collection_activities (
      organization_id,
      case_id,
      activity_type,
      content,
      created_by
    )
    values (
      completed_delivery.organization_id,
      completed_delivery.case_id,
      'status_change',
      'Payment reminder sent by email to ' ||
        completed_delivery.recipient_email,
      completed_delivery.requested_by
    );
  end if;
end;
$$;

-- Only the trusted server may finalize Gmail deliveries.
revoke all on function public.complete_collection_message_delivery(
  uuid, text, text, text, text
) from PUBLIC, anon, authenticated;

grant execute on function public.complete_collection_message_delivery(
  uuid, text, text, text, text
) to service_role;
