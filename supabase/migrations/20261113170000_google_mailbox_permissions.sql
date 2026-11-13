-- Track Gmail read authorization separately from sending capability.
-- Existing connections remain sending-only until reauthorized.

alter table public.company_email_connections
  add column gmail_read_enabled boolean not null default false;

comment on column public.company_email_connections.gmail_read_enabled
  is 'True only after the OAuth callback verifies Gmail read permission.';

create index company_email_connections_gmail_sync_idx
  on public.company_email_connections (id)
  where provider = 'google'
    and status = 'connected'
    and gmail_read_enabled = true;

-- Replace the old signature rather than leaving an obsolete entry point.
drop function if exists public.complete_google_mailbox_connection(
  uuid, uuid, text, text, text, text, timestamptz
);

create function public.complete_google_mailbox_connection(
  target_user_id uuid, target_organization_id uuid, target_email text,
  target_display_name text, encrypted_access_token text,
  encrypted_refresh_token text, token_expires_at timestamptz,
  target_gmail_read_enabled boolean
) returns uuid language plpgsql security definer set search_path = '' as $$
declare connection_uuid uuid;
begin
  if target_user_id is null or target_organization_id is null or not exists (
    select 1 from public.organization_members m
    where m.user_id = target_user_id and m.organization_id = target_organization_id
      and m.role in ('owner','admin')
  ) then raise exception 'Not authorized'; end if;
  if target_email is null or length(trim(target_email)) not between 3 and 320
     or target_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     or encrypted_access_token is null or length(encrypted_access_token) < 20
     or encrypted_refresh_token is null or length(encrypted_refresh_token) < 20
     or token_expires_at is null then raise exception 'Invalid connection data'; end if;
  insert into public.company_email_connections
    (organization_id, provider, email_address, display_name, status, connected_by, connected_at, disconnected_at, updated_at, gmail_read_enabled)
  values (target_organization_id, 'google', lower(trim(target_email)), left(target_display_name, 200), 'connected', target_user_id, now(), null, now(), coalesce(target_gmail_read_enabled, false))
  on conflict (organization_id, provider, email_address) do update set
    display_name = excluded.display_name, status = 'connected',
    gmail_read_enabled = coalesce(target_gmail_read_enabled, false),
    connected_by = target_user_id, connected_at = now(), disconnected_at = null, updated_at = now()
  returning id into connection_uuid;
  insert into public.company_email_credentials
    (connection_id, access_token_ciphertext, refresh_token_ciphertext, access_token_expires_at)
  values (connection_uuid, encrypted_access_token, encrypted_refresh_token, token_expires_at)
  on conflict (connection_id) do update set
    access_token_ciphertext = excluded.access_token_ciphertext,
    refresh_token_ciphertext = excluded.refresh_token_ciphertext,
    access_token_expires_at = excluded.access_token_expires_at, updated_at = now();
  return connection_uuid;
end; $$;

revoke all on function public.complete_google_mailbox_connection(
  uuid, uuid, text, text, text, text, timestamptz, boolean
) from PUBLIC, anon, authenticated;

grant execute on function public.complete_google_mailbox_connection(
  uuid, uuid, text, text, text, text, timestamptz, boolean
) to service_role;
