-- Recensa: securely create a collection case for an overdue invoice.

create or replace function public.create_collection_case(
  target_organization_id uuid,
  target_invoice_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid;
  new_case_id uuid;
begin
  current_user_id := (select auth.uid());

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
    raise exception 'Not authorized to create collection cases';
  end if;

  if not exists (
    select 1
    from public.invoices i
    where i.id = target_invoice_id
      and i.organization_id = target_organization_id
      and i.status = 'open'
      and i.outstanding_amount > 0
      and i.due_date < current_date
  ) then
    raise exception 'Invoice is not eligible for collection';
  end if;

  insert into public.collection_cases (
    organization_id,
    invoice_id,
    status
  )
  values (
    target_organization_id,
    target_invoice_id,
    'not_contacted'
  )
  returning id into new_case_id;

  return new_case_id;
end;
$$;

revoke all on function public.create_collection_case(uuid, uuid)
from public, anon;

grant execute on function public.create_collection_case(uuid, uuid)
to authenticated;
