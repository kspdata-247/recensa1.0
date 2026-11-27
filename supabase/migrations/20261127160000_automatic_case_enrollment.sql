-- Automatically enroll recently reconciled overdue invoices.
-- This function never generates or sends messages.

create or replace function public.enroll_overdue_collection_cases(
  target_connection_id uuid
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  conn record;
  automation_enabled boolean;
  enrolled_count integer;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Service role required';
  end if;

  select id, organization_id, last_sync_completed_at
  into conn
  from public.accounting_connections
  where id = target_connection_id
    and provider = 'quickbooks'
    and status = 'connected'
    and last_sync_error is null
    and last_sync_completed_at >= now() - interval '1 hour'
    and last_sync_completed_at <= now()
  for update;

  if not found then
    return 0;
  end if;

  select enabled into automation_enabled
  from public.collection_automation_settings
  where organization_id = conn.organization_id
  for update;

  if automation_enabled is distinct from true then
    return 0;
  end if;

  with eligible as (
    select i.id, i.organization_id
    from public.invoices i
    join public.accounting_invoice_mappings m
      on m.invoice_id = i.id
      and m.organization_id = i.organization_id
    where i.organization_id = conn.organization_id
      and m.connection_id = conn.id
      and m.last_synced_at = conn.last_sync_completed_at
      and i.status = 'open'
      and i.outstanding_amount > 0
      and i.due_date < (now() at time zone 'UTC')::date
      and not exists (
        select 1
        from public.collection_cases cc
        where cc.organization_id = i.organization_id
          and cc.invoice_id = i.id
      )
    order by i.id
    for update of i
  ),
  enrolled as (
    insert into public.collection_cases (
      organization_id,
      invoice_id,
      status
    )
    select organization_id, id, 'not_contacted'
    from eligible
    on conflict (organization_id, invoice_id) do nothing
    returning id
  )
  select count(*)::integer into enrolled_count
  from enrolled;

  return enrolled_count;
end;
$$;

revoke all on function public.enroll_overdue_collection_cases(uuid)
from public, anon, authenticated;

grant execute on function public.enroll_overdue_collection_cases(uuid)
to service_role;
