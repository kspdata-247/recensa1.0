-- Tokens are encrypted in the Next.js server before storage.
-- No client/table access to encrypted credentials.
create table public.company_email_credentials (
  connection_id uuid primary key references public.company_email_connections(id) on delete cascade,
  access_token_ciphertext text not null,
  refresh_token_ciphertext text,
  access_token_expires_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.company_email_credentials enable row level security;
revoke all on public.company_email_credentials from public, anon, authenticated;

create or replace function public.complete_google_mailbox_connection(
  target_email text,
  target_display_name text,
  encrypted_access_token text,
  encrypted_refresh_token text,
  token_expires_at timestamptz
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  current_user_id uuid := (select auth.uid());
  org_id uuid;
  connection_uuid uuid;
begin
  if current_user_id is null then raise exception 'Authentication required'; end if;
  select m.organization_id into org_id
  from public.organization_members m
  where m.user_id = current_user_id and m.role in ('owner','admin')
  order by m.organization_id limit 1;
  if org_id is null then raise exception 'Not authorized'; end if;
  if target_email is null or length(trim(target_email)) not between 3 and 320
     or target_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     or length(encrypted_access_token) < 20
     or encrypted_refresh_token is null or length(encrypted_refresh_token) < 20
     or token_expires_at is null then
    raise exception 'Invalid connection data';
  end if;
  insert into public.company_email_connections
    (organization_id, provider, email_address, display_name, status, connected_by, connected_at, disconnected_at, updated_at)
  values (org_id, 'google', lower(trim(target_email)), left(target_display_name, 200), 'connected', current_user_id, now(), null, now())
  on conflict (organization_id, provider, email_address) do update set
    display_name = excluded.display_name, status = 'connected',
    connected_by = current_user_id, connected_at = now(), disconnected_at = null, updated_at = now()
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

create or replace function public.disconnect_company_mailbox(target_connection_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare current_user_id uuid := (select auth.uid());
begin
  if current_user_id is null then raise exception 'Authentication required'; end if;
  if not exists (
    select 1 from public.company_email_connections c
    join public.organization_members m on m.organization_id = c.organization_id
    where c.id = target_connection_id and m.user_id = current_user_id
      and m.role in ('owner','admin')
  ) then raise exception 'Not authorized'; end if;
  delete from public.company_email_credentials where connection_id = target_connection_id;
  update public.company_email_connections set status='disconnected', disconnected_at=now(), updated_at=now()
  where id = target_connection_id;
end; $$;
revoke all on function public.complete_google_mailbox_connection(text,text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.disconnect_company_mailbox(uuid) from public,anon,authenticated;
grant execute on function public.complete_google_mailbox_connection(text,text,text,text,timestamptz) to authenticated;
grant execute on function public.disconnect_company_mailbox(uuid) to authenticated;
