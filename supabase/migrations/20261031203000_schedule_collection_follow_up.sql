-- Recensa: schedule an internal collection follow-up.
-- Does not send customer communications or modify invoice balances.

create or replace function public.schedule_collection_follow_up(
  target_organization_id uuid,
  target_case_id uuid,
  target_follow_up_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  current_case_status text;
  current_invoice_status text;
  current_outstanding numeric;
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
    raise exception 'Not authorized to schedule follow-ups';
  end if;

  if target_follow_up_at is null
     or target_follow_up_at <= now() then
    raise exception 'Follow-up must be scheduled for a future date and time';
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

  if current_case_status in ('disputed', 'resolved', 'payment_promised')
     or current_invoice_status <> 'open'
     or current_outstanding <= 0 then
    raise exception 'This case is not eligible for follow-up scheduling';
  end if;

  update public.collection_cases
  set next_follow_up_at = target_follow_up_at,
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
    'status_change',
    'Next follow-up scheduled for ' ||
      to_char(target_follow_up_at at time zone 'UTC',
              'YYYY-MM-DD HH24:MI') || ' UTC',
    current_user_id
  );

  return target_case_id;
end;
$$;

revoke all on function public.schedule_collection_follow_up(
  uuid, uuid, timestamptz
) from public, anon;

grant execute on function public.schedule_collection_follow_up(
  uuid, uuid, timestamptz
) to authenticated;
