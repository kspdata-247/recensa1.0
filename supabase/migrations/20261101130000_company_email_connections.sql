-- Company mailbox connection metadata.
-- No credentials, OAuth tokens or outgoing messages are stored here.

create table public.company_email_connections (
  id uuid primary key default gen_random_uuid(),

  organization_id uuid not null
    references public.organizations(id) on delete cascade,

  provider text not null
    check (provider in ('google', 'microsoft')),

  email_address text not null
    check (char_length(email_address) between 3 and 320),

  display_name text,

  status text not null default 'pending'
    check (status in ('pending', 'connected', 'needs_attention', 'disconnected')),

  connected_by uuid references auth.users(id),
  connected_at timestamptz,
  disconnected_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, provider, email_address)
);

create index company_email_connections_org_idx
  on public.company_email_connections (organization_id);

alter table public.company_email_connections
  enable row level security;

create policy company_email_connections_select
on public.company_email_connections
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.company_email_connections
to authenticated;

-- No direct INSERT, UPDATE or DELETE grants.
-- Future writes must use authorized server-side functions.
