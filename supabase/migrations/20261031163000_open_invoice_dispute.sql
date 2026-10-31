-- Recensa: secure invoice dispute creation.
-- No customer communication is initiated.

create unique index invoice_disputes_one_active_per_case_idx
on public.invoice_disputes (case_id)
where status in ('open', 'under_review');

create or replace function public.open_invoice_dispute(
  target_organization_id uuid,
  target_case_id uuid,
  dispute_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  clean_reason text := trim(dispute_reason);
  current_case_status text;
  current_invoice_status text;
  current_outstanding numeric;
  new_dispute_id uuid;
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
    raise exception 'Not authorized to open invoice disputes';
  end if;

  if clean_reason is null
     or char_length(clean_reason) < 1
     or char_length(clean_reason) > 5000 then
    raise exception 'Dispute reason must contain 1 to 5000 characters';
  end if;

  select
    cc.status,
    i.status,
    i.outstanding_amount
  into
    current_case_status,
    current_invoice_status,
    current_outstanding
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

  if current_case_status in ('resolved', 'disputed')
     or current_invoice_status <> 'open'
     or current_outstanding <= 0 then
    raise exception 'Case is not eligible for a new dispute';
  end if;

  if exists (
    select 1
    from public.invoice_disputes d
    where d.organization_id = target_organization_id
      and d.case_id = target_case_id
      and d.status in ('open', 'under_review')
  ) then
    raise exception 'An unresolved dispute already exists';
  end if;

  if exists (
    select 1
    from public.payment_commitments pc
    where pc.organization_id = target_organization_id
      and pc.case_id = target_case_id
      and pc.status = 'pending'
  ) then
    raise exception 'Resolve the pending payment commitment before opening a dispute';
  end if;

  insert into public.invoice_disputes (
    organization_id,
    case_id,
    reason,
    status
  )
  values (
    target_organization_id,
    target_case_id,
    clean_reason,
    'open'
  )
  returning id into new_dispute_id;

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
    'Invoice dispute opened: ' || clean_reason,
    current_user_id
  );

  update public.collection_cases
  set status = 'disputed',
      next_follow_up_at = null,
      updated_at = now()
  where id = target_case_id
    and organization_id = target_organization_id;

  return new_dispute_id;
end;
$$;

revoke all on function public.open_invoice_dispute(
  uuid, uuid, text
) from public, anon;

grant execute on function public.open_invoice_dispute(
  uuid, uuid, text
) to authenticated;
