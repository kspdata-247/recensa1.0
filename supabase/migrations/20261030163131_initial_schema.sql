-- Recensa: Initial database foundation
-- Organizations, memberships, and tenant isolation

create extension if not exists pgcrypto;

-- Organizations
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 2 and 150),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Organization memberships
create table public.organization_members (
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  user_id uuid not null
    references auth.users(id) on delete cascade,
  role text not null default 'member'
    check (role in ('owner', 'admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);

create index organization_members_user_id_idx
  on public.organization_members(user_id);

-- Internal authorization helper
-- Runs with the function owner's privileges to avoid recursive RLS.
create function public.is_organization_member(
  target_organization_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.organization_members
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
  );
$$;

-- Allow signed-in users to check their membership.
revoke all on function public.is_organization_member(uuid) from public;
grant execute on function public.is_organization_member(uuid)
  to authenticated;

-- Enable RLS
alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;

-- Members can read their own organization.
create policy "Members can view their organization"
on public.organizations
for select
to authenticated
using (
  public.is_organization_member(id)
);

-- Members can see other members of their organization.
create policy "Members can view organization memberships"
on public.organization_members
for select
to authenticated
using (
  public.is_organization_member(organization_id)
);

-- No direct INSERT, UPDATE, or DELETE policies.
-- Organization creation and membership changes will use
-- narrowly scoped database functions with authorization checks.

-- Prevent API roles from creating or replacing objects in public.
revoke create on schema public from public;
revoke create on schema public from anon, authenticated;

