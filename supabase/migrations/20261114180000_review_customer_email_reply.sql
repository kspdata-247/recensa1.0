create function public.review_customer_email_reply(
  target_reply_id uuid,
  target_outcome text,
  target_note text,
  target_related_record_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  reviewer_id uuid := (select auth.uid());
  reply_record record;
  reply_received_at timestamptz;
  clean_note text := nullif(trim(target_note), '');
begin
  if reviewer_id is null then
    raise exception 'Authentication required';
  end if;

  if target_outcome is null
     or target_outcome not in ('general_response', 'payment_inquiry', 'payment_discussion', 'dispute') then
    raise exception 'Invalid review outcome';
  end if;

  if clean_note is null or char_length(clean_note) > 5000 then
    raise exception 'A review note of 1 to 5000 characters is required';
  end if;

  select id, organization_id, case_id, review_status, received_at
  into reply_record
  from public.customer_email_replies
  where id = target_reply_id
  for update;

  if not found then
    raise exception 'Customer reply not found';
  end if;

  if not exists (
    select 1
    from public.organization_members m
    where m.organization_id = reply_record.organization_id
      and m.user_id = reviewer_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to review customer replies';
  end if;

  if reply_record.review_status <> 'pending' then
    return false;
  end if;

  reply_received_at := reply_record.received_at;

  if target_outcome = 'payment_discussion' and not exists (
    select 1
    from public.payment_commitments pc
    where pc.id = target_related_record_id
      and pc.organization_id = reply_record.organization_id
      and pc.case_id = reply_record.case_id
      and pc.created_at >= reply_received_at
  ) then
    raise exception
      'Select a payment commitment recorded after this customer reply';
  end if;

  if target_outcome = 'dispute' and not exists (
    select 1
    from public.invoice_disputes d
    where d.id = target_related_record_id
      and d.organization_id = reply_record.organization_id
      and d.case_id = reply_record.case_id
      and d.opened_at >= reply_received_at
      and d.status in ('open', 'under_review')
  ) then
    raise exception
      'Select an open dispute recorded after this customer reply';
  end if;

  if target_outcome in ('general_response', 'payment_inquiry')
     and target_related_record_id is not null then
    raise exception 'This review outcome does not accept a related record';
  end if;

  update public.customer_email_replies
  set review_status = 'reviewed',
      reviewed_by = reviewer_id,
      reviewed_at = now()
  where id = target_reply_id;

  insert into public.collection_activities (
    organization_id,
    case_id,
    activity_type,
    content,
    created_by
  )
  values (
    reply_record.organization_id,
    reply_record.case_id,
    'customer_reply',
    'Customer reply reviewed (' ||
      replace(target_outcome, '_', ' ') ||
      '): ' || clean_note ||
      case
        when target_related_record_id is not null
          then ' [Related record: ' || target_related_record_id::text || ']'
        else ''
      end,
    reviewer_id
  );

  return true;
end;
$$;

revoke all on function public.review_customer_email_reply(uuid, text, text, uuid)
  from public, anon, authenticated;

grant execute on function public.review_customer_email_reply(uuid, text, text, uuid)
  to authenticated;
