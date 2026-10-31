-- Recensa: controlled dispute resolution.
-- Does not modify invoice balances or send communications.

create or replace function public.resolve_invoice_dispute(
  target_organization_id uuid,
  target_dispute_id uuid,
  resolution_status text,
  resolution_explanation text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  clean_explanation text := trim(resolution_explanation);
  target_case_id uuid;
  current_case_status text;
  current_dispute_status text;
  current_invoice_status text;
  current_outstanding numeric;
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
    raise exception 'Not authorized to resolve disputes';
  end if;

  if resolution_status is null
     or resolution_status not in ('resolved', 'rejected') then
    raise exception 'Invalid dispute resolution status';
  end if;

  if clean_explanation is null
     or char_length(clean_explanation) < 1
     or char_length(clean_explanation) > 5000 then
    raise exception 'Resolution explanation must contain 1 to 5000 characters';
  end if;

  -- Lock the case, invoice, and dispute in one transaction.
  select
    d.case_id,
    d.status,
    cc.status,
    i.status,
    i.outstanding_amount
  into
    target_case_id,
    current_dispute_status,
    current_case_status,
    current_invoice_status,
    current_outstanding
  from public.invoice_disputes d
  join public.collection_cases cc
    on cc.id = d.case_id
    and cc.organization_id = d.organization_id
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  where d.id = target_dispute_id
    and d.organization_id = target_organization_id
  for update of cc, i, d;

  if not found then
    raise exception 'Dispute not found';
  end if;

  if current_dispute_status not in ('open', 'under_review')
     or current_case_status <> 'disputed' then
    raise exception 'Dispute is not active';
  end if;

  if current_invoice_status = 'open'
     and current_outstanding > 0 then
    new_case_status := 'follow_up_due';
  else
    new_case_status := 'resolved';
  end if;

  update public.invoice_disputes
  set status = resolution_status,
      resolution_notes = clean_explanation,
      resolved_at = now()
  where id = target_dispute_id
    and organization_id = target_organization_id;

  update public.collection_cases
  set status = new_case_status,
      next_follow_up_at = null,
      updated_at = now()
  where id = target_case_id
    and organization_id = target_organization_id;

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
    'dispute_update',
    'Dispute ' || resolution_status || ': ' || clean_explanation,
    current_user_id
  );

  return target_case_id;
end;
$$;

revoke all on function public.resolve_invoice_dispute(
  uuid, uuid, text, text
) from public, anon;

grant execute on function public.resolve_invoice_dispute(
  uuid, uuid, text, text
) to authenticated;
