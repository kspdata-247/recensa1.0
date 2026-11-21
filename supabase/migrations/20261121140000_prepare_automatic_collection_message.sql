-- Prepare an automatic collection message without claiming or sending it.
-- Service-role only. Sending remains disabled.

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
  for update of cc, i;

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
      and md.status = 'failed'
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

  return prepared_draft_id;
end;
$function$;

revoke all on function public.prepare_automatic_collection_message(uuid)
  from public, anon, authenticated;

grant execute on function public.prepare_automatic_collection_message(uuid)
  to service_role;
