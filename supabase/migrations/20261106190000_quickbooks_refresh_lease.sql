-- Coordinate QuickBooks token refresh across server instances.
-- Only the service role can acquire or release refresh leases.

create table public.accounting_refresh_leases (
  connection_id uuid primary key
    references public.accounting_connections(id) on delete cascade,
  lease_owner uuid not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.accounting_refresh_leases enable row level security;

revoke all on public.accounting_refresh_leases
  from public, anon, authenticated;

create or replace function public.acquire_quickbooks_refresh_lease(
  target_connection_id uuid,
  target_lease_owner uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  acquired boolean;
begin
  if target_connection_id is null or target_lease_owner is null then
    raise exception 'Invalid QuickBooks refresh lease request';
  end if;

  insert into public.accounting_refresh_leases (
    connection_id, lease_owner, expires_at
  )
  select c.id, target_lease_owner, clock_timestamp() + interval '60 seconds'
  from public.accounting_connections c
  where c.id = target_connection_id
    and c.provider = 'quickbooks'
    and c.status = 'connected'
  on conflict (connection_id) do update
  set
    lease_owner = excluded.lease_owner,
    expires_at = excluded.expires_at
  where public.accounting_refresh_leases.expires_at < clock_timestamp()
  returning true into acquired;

  return coalesce(acquired, false);
end;
$$;

create or replace function public.release_quickbooks_refresh_lease(
  target_connection_id uuid,
  target_lease_owner uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  released boolean;
begin
  if target_connection_id is null or target_lease_owner is null then
    return false;
  end if;

  delete from public.accounting_refresh_leases
  where connection_id = target_connection_id
    and lease_owner = target_lease_owner
  returning true into released;

  return coalesce(released, false);
end;
$$;

revoke all on function public.acquire_quickbooks_refresh_lease(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.release_quickbooks_refresh_lease(uuid, uuid)
  from public, anon, authenticated;

grant execute on function public.acquire_quickbooks_refresh_lease(uuid, uuid)
  to service_role;
grant execute on function public.release_quickbooks_refresh_lease(uuid, uuid)
  to service_role;
