-- Automation authorization state only. No background sending is enabled.
create table public.collection_automation_settings (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  enabled boolean not null default false,
  activated_at timestamptz,
  paused_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint activated_when_enabled check (not enabled or activated_at is not null)
);

alter table public.collection_automation_settings enable row level security;
create policy collection_automation_settings_select
on public.collection_automation_settings for select to authenticated
using (public.is_organization_member(organization_id));
grant select on public.collection_automation_settings to authenticated;

create function public.set_collection_automation_state(
  target_organization_id uuid,
  target_enabled boolean
)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required';
  end if;
  if target_enabled is null then
    raise exception 'Invalid automation state';
  end if;
  if not exists (
    select 1 from public.organization_members
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
      and role in ('owner','admin')
  ) then
    raise exception 'Not authorized';
  end if;

  -- Activation is intentionally locked until the worker, reconciliation,
  -- reply checks and automated delivery safety tests are complete.
  if target_enabled then
    raise exception 'Automatic sending is not available yet';
  end if;

  insert into public.collection_automation_settings
    (organization_id, enabled, paused_at, updated_at)
  values (target_organization_id, false, now(), now())
  on conflict (organization_id) do update
    set enabled = false, paused_at = now(), updated_at = now();
end;
$$;

revoke all on function public.set_collection_automation_state(uuid,boolean)
from public, anon;
grant execute on function public.set_collection_automation_state(uuid,boolean)
to authenticated;
