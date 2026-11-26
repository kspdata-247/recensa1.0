-- Read-only organization synchronization readiness. Never authorizes sending.
create or replace function public.preview_collection_sync_readiness(
  target_organization_id uuid
)
returns table (
  accounting_fresh boolean,
  replies_fresh boolean,
  ready boolean
)
language plpgsql security definer set search_path = ''
as $$
declare
  has_accounting boolean;
  has_replies boolean;
begin
  if (select auth.uid()) is null or not exists (
    select 1 from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner','admin')
  ) then
    raise exception 'Not authorized';
  end if;

  select exists (
    select 1 from public.accounting_connections a
    where a.organization_id = target_organization_id
      and a.provider = 'quickbooks'
      and a.status = 'connected'
      and a.last_sync_completed_at >= now() - interval '1 hour'
  ) into has_accounting;

  select exists (
    select 1 from public.company_email_connections c
    join public.gmail_reply_sync_state s on s.connection_id = c.id
    where c.organization_id = target_organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and s.sync_status = 'healthy'
      and s.last_success_at >= now() - interval '15 minutes'
  ) into has_replies;

  -- Match the automatic delivery worker's mailbox uniqueness requirement.
  has_replies := has_replies and (
    select count(*) = 1
    from public.company_email_connections c
    where c.organization_id = target_organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
  );

  return query select has_accounting, has_replies,
    (has_accounting and has_replies);
end;
$$;

revoke all on function public.preview_collection_sync_readiness(uuid)
from public, anon;
grant execute on function public.preview_collection_sync_readiness(uuid)
to authenticated;
