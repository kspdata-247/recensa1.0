-- Allow operator review of pending commitments after accounting reconciliation.
-- Never modify invoice balances or automatically declare a promise fulfilled.

-- Recensa: controlled payment commitment outcomes.
-- Never changes invoice balances or sends communications.

create or replace function public.update_payment_commitment(
  target_organization_id uuid,
  target_commitment_id uuid,
  target_status text,
  outcome_notes text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  clean_notes text := nullif(trim(outcome_notes), '');
  current_commitment_status text;
  current_case_status text;
  current_invoice_status text;
  current_outstanding numeric;
  target_case_id uuid;
  new_case_status text;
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
    raise exception 'Not authorized to update payment commitments';
  end if;

  if target_status is null
     or target_status not in ('fulfilled', 'missed', 'cancelled') then
    raise exception 'Invalid payment commitment outcome';
  end if;

  if clean_notes is null
     or char_length(clean_notes) > 5000 then
    raise exception 'An outcome explanation of 1 to 5000 characters is required';
  end if;

  -- Lock the case, invoice, and commitment together.
  select
    pc.case_id,
    pc.status,
    cc.status,
    i.status,
    i.outstanding_amount
  into
    target_case_id,
    current_commitment_status,
    current_case_status,
    current_invoice_status,
    current_outstanding
  from public.payment_commitments pc
  join public.collection_cases cc
    on cc.id = pc.case_id
    and cc.organization_id = pc.organization_id
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  where pc.id = target_commitment_id
    and pc.organization_id = target_organization_id
  for update of cc, i, pc;

  if not found then
    raise exception 'Payment commitment not found';
  end if;

  if current_commitment_status <> 'pending' then
    raise exception 'Payment commitment has already been finalized';
  end if;

  if current_case_status <> 'payment_promised'
     and not (
       current_case_status = 'resolved'
       and current_invoice_status = 'paid'
       and current_outstanding = 0
     ) then
    raise exception 'Collection case is not awaiting a payment promise';
  end if;

  if current_invoice_status = 'paid'
     and current_outstanding = 0 then
    new_case_status := 'resolved';
  elsif current_invoice_status = 'open'
        and current_outstanding > 0 then
    new_case_status := 'follow_up_due';
  else
    raise exception 'Invoice requires reconciliation before finalizing commitment';
  end if;

  update public.payment_commitments
  set status = target_status,
      notes = case
        when notes is null or trim(notes) = ''
          then 'Outcome: ' || clean_notes
        else notes || E'\nOutcome: ' || clean_notes
      end,
      updated_at = now()
  where id = target_commitment_id
    and organization_id = target_organization_id;

  if current_case_status <> 'resolved' then
    update public.collection_cases
    set status = new_case_status,
        next_follow_up_at = null,
        updated_at = now()
    where id = target_case_id
      and organization_id = target_organization_id;
  end if;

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
    'Payment commitment ' || target_status || ': ' || clean_notes,
    current_user_id
  );

  return target_case_id;
end;
$$;

revoke all on function public.update_payment_commitment(
  uuid, uuid, text, text
) from public, anon;

grant execute on function public.update_payment_commitment(
  uuid, uuid, text, text
) to authenticated;
