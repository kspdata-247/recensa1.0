-- Atomically rotate encrypted QuickBooks credentials.
-- Service-role only. A stale refresh attempt cannot overwrite newer tokens.

create or replace function public.rotate_quickbooks_credentials(
  target_connection_id uuid,
  expected_refresh_token_ciphertext text,
  new_access_token_ciphertext text,
  new_refresh_token_ciphertext text,
  new_access_expires_at timestamptz,
  new_refresh_expires_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  rotated boolean;
begin
  if target_connection_id is null
    or nullif(expected_refresh_token_ciphertext, '') is null
    or nullif(new_access_token_ciphertext, '') is null
    or nullif(new_refresh_token_ciphertext, '') is null
    or new_access_expires_at is null
    or new_refresh_expires_at is null
    or new_access_expires_at <= now()
    or new_refresh_expires_at <= now()
  then
    raise exception 'Invalid QuickBooks credential rotation request';
  end if;

  update public.accounting_credentials
  set
    access_token_ciphertext = new_access_token_ciphertext,
    refresh_token_ciphertext = new_refresh_token_ciphertext,
    access_token_expires_at = new_access_expires_at,
    refresh_token_expires_at = new_refresh_expires_at,
    updated_at = now()
  where connection_id = target_connection_id
    and refresh_token_ciphertext = expected_refresh_token_ciphertext
    and exists (
      select 1
      from public.accounting_connections c
      where c.id = target_connection_id
        and c.provider = 'quickbooks'
        and c.status = 'connected'
    )
  returning true into rotated;

  return coalesce(rotated, false);
end;
$$;

revoke all on function public.rotate_quickbooks_credentials(
  uuid, text, text, text, timestamptz, timestamptz
) from public, anon, authenticated;

grant execute on function public.rotate_quickbooks_credentials(
  uuid, text, text, text, timestamptz, timestamptz
) to service_role;
