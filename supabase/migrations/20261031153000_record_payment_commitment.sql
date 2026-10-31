-- Recensa: secure payment commitment recording.

create unique index payment_commitments_one_pending_per_case_idx
on public.payment_commitments (case_id)
where status = 'pending';

create or replace function public.record_payment_commitment(
  target_organization_id uuid,
  target_case_id uuid,
  promised_amount numeric,
  promised_currency text,
  target_promised_date date,
  commitment_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  invoice_currency text;
  invoice_outstanding numeric;
  invoice_status text;
  case_status text;
  new_commitment_id uuid;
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
    raise exception 'Not authorized to record payment commitments';
  end if;

  select
    i.currency,
    i.outstanding_amount,
    i.status,
    cc.status
  into
    invoice_currency,
    invoice_outstanding,
    invoice_status,
    case_status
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

  if invoice_status <> 'open'
     or invoice_outstanding <= 0
     or case_status in ('resolved', 'disputed') then
    raise exception 'Case is not eligible for a payment commitment';
  end if;

  if promised_currency is distinct from invoice_currency then
    raise exception 'Commitment currency must match invoice currency';
  end if;

  if promised_amount is null
     or promised_amount <= 0
     or promised_amount > invoice_outstanding
     or promised_amount <> round(promised_amount, 2) then
    raise exception 'Invalid commitment amount';
  end if;

  if target_promised_date is null
     or target_promised_date < current_date then
    raise exception 'Promise date cannot be in the past';
  end if;

  if commitment_notes is not null
     and char_length(commitment_notes) > 5000 then
    raise exception 'Commitment notes are too long';
  end if;

  if exists (
    select 1
    from public.payment_commitments pc
    where pc.case_id = target_case_id
      and pc.organization_id = target_organization_id
      and pc.status = 'pending'
  ) then
    raise exception 'An active payment commitment already exists';
  end if;

  insert into public.payment_commitments (
    organization_id,
    case_id,
    amount,
    currency,
    promised_date,
    notes
  )
  values (
    target_organization_id,
    target_case_id,
    promised_amount,
    promised_currency,
    target_promised_date,
    nullif(trim(commitment_notes), '')
  )
  returning id into new_commitment_id;

  insert into public.collection_activities (
    organization_id,
    case_id,
    activity_type,
    content,
    created_by
  )
  values (
    target_organization_id,
    target_case_id,
    'payment_update',
    'Payment commitment recorded: '
      || promised_currency || ' '
      || to_char(promised_amount, 'FM9999999999999990.00')
      || ' due ' || target_promised_date::text,
    current_user_id
  );

  update public.collection_cases
  set status = 'payment_promised',
      next_follow_up_at = null,
      updated_at = now()
  where id = target_case_id
    and organization_id = target_organization_id;

  return new_commitment_id;
end;
$$;

revoke all on function public.record_payment_commitment(
  uuid, uuid, numeric, text, date, text
) from public, anon;

grant execute on function public.record_payment_commitment(
  uuid, uuid, numeric, text, date, text
) to authenticated;
