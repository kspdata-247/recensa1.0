-- Record confirmed email contact as part of delivery completion.
-- Preserve Gmail evidence and existing follow-up schedules.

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
