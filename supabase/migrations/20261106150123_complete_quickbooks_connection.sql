-- Atomically complete a QuickBooks Online connection.
-- Only the trusted server may invoke this function.

create or replace function public.complete_quickbooks_connection(
  target_user_id uuid,
  target_organization_id uuid,
  target_company_id text,
  target_company_name text,
  encrypted_access_token text,
  encrypted_refresh_token text,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  connection_uuid uuid;
  existing_connection public.accounting_connections%rowtype;
begin
  if target_user_id is null
     or target_organization_id is null
     or not exists (
       select 1
       from public.organization_members m
       where m.user_id = target_user_id
         and m.organization_id = target_organization_id
         and m.role in ('owner', 'admin')
     )
  then
    raise exception 'Not authorized';
  end if;

  if target_company_id is null
     or length(btrim(target_company_id)) not between 1 and 200
     or encrypted_access_token is null
     or length(encrypted_access_token) < 20
     or encrypted_refresh_token is null
     or length(encrypted_refresh_token) < 20
     or access_expires_at is null
     or refresh_expires_at is null
     or access_expires_at <= now()
     or refresh_expires_at <= now()
  then
    raise exception 'Invalid connection data';
  end if;

  -- Serialize connection attempts, including concurrent first connections.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('recensa:quickbooks:connections', 0)
  );

  -- Never transfer an active QuickBooks company between organizations.
  if exists (
    select 1
    from public.accounting_connections c
    where c.provider = 'quickbooks'
      and c.external_company_id = btrim(target_company_id)
      and c.organization_id <> target_organization_id
      and c.status in ('pending', 'connected', 'needs_attention')
  ) then
    raise exception 'QuickBooks company already connected';
  end if;

  -- Only one active QuickBooks company per Recensa organization.
  if exists (
    select 1
    from public.accounting_connections c
    where c.organization_id = target_organization_id
      and c.provider = 'quickbooks'
      and c.external_company_id <> btrim(target_company_id)
      and c.status in ('pending', 'connected', 'needs_attention')
  ) then
    raise exception 'Organization already has a QuickBooks connection';
  end if;

  select *
    into existing_connection
  from public.accounting_connections c
  where c.organization_id = target_organization_id
    and c.provider = 'quickbooks'
    and c.external_company_id = btrim(target_company_id)
  for update;

  if found then
    connection_uuid := existing_connection.id;

    update public.accounting_connections
    set company_name = nullif(left(btrim(target_company_name), 200), ''),
        status = 'connected',
        connected_by = target_user_id,
        connected_at = now(),
        disconnected_at = null,
        last_sync_error = null,
        updated_at = now()
    where id = connection_uuid;
  else
    insert into public.accounting_connections (
      organization_id,
      provider,
      external_company_id,
      company_name,
      status,
      connected_by,
      connected_at
    )
    values (
      target_organization_id,
      'quickbooks',
      btrim(target_company_id),
      nullif(left(btrim(target_company_name), 200), ''),
      'connected',
      target_user_id,
      now()
    )
    returning id into connection_uuid;
  end if;

  insert into public.accounting_credentials (
    connection_id,
    access_token_ciphertext,
    refresh_token_ciphertext,
    access_token_expires_at,
    refresh_token_expires_at
  )
  values (
    connection_uuid,
    encrypted_access_token,
    encrypted_refresh_token,
    access_expires_at,
    refresh_expires_at
  )
  on conflict (connection_id)
  do update set
    access_token_ciphertext = excluded.access_token_ciphertext,
    refresh_token_ciphertext = excluded.refresh_token_ciphertext,
    access_token_expires_at = excluded.access_token_expires_at,
    refresh_token_expires_at = excluded.refresh_token_expires_at,
    updated_at = now();

  return connection_uuid;
end;
$$;

revoke all on function public.complete_quickbooks_connection(
  uuid, uuid, text, text, text, text, timestamptz, timestamptz
) from public, anon, authenticated;

grant execute on function public.complete_quickbooks_connection(
  uuid, uuid, text, text, text, text, timestamptz, timestamptz
) to service_role;
