-- Preserve Gmail message IDs for uncertain delivery outcomes.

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
    and status = 'sending';

  if not found then
    raise exception 'Delivery not found or already finalized';
  end if;
end;
$$;
