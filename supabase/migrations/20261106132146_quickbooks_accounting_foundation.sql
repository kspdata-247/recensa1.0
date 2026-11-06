-- Recensa: QuickBooks Online accounting integration foundation.
-- Read-only accounting synchronization. No customer messaging.

create table public.accounting_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  provider text not null default 'quickbooks'
    check (provider = 'quickbooks'),
  external_company_id text not null
    check (char_length(btrim(external_company_id)) between 1 and 200),
  company_name text,
  status text not null default 'pending'
    check (status in ('pending', 'connected', 'needs_attention', 'disconnected')),
  connected_by uuid references auth.users(id),
  connected_at timestamptz,
  disconnected_at timestamptz,
  last_sync_started_at timestamptz,
  last_sync_completed_at timestamptz,
  last_sync_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (id, organization_id),
  unique (organization_id, provider, external_company_id)
);

-- One active connection per QuickBooks company across Recensa.
create unique index accounting_active_company_idx
  on public.accounting_connections (provider, external_company_id)
  where status in ('pending', 'connected', 'needs_attention');

-- One active QuickBooks company per Recensa organization initially.
create unique index accounting_active_organization_idx
  on public.accounting_connections (organization_id, provider)
  where status in ('pending', 'connected', 'needs_attention');

create index accounting_connections_org_idx
  on public.accounting_connections (organization_id);

alter table public.accounting_connections enable row level security;

create policy accounting_connections_select
on public.accounting_connections
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.accounting_connections to authenticated;


-- OAuth credentials are encrypted by the Next.js server.
-- Never expose these rows to browser clients.
create table public.accounting_credentials (
  connection_id uuid primary key
    references public.accounting_connections(id) on delete cascade,
  access_token_ciphertext text not null,
  refresh_token_ciphertext text not null,
  access_token_expires_at timestamptz not null,
  refresh_token_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.accounting_credentials enable row level security;

revoke all on public.accounting_credentials
  from public, anon, authenticated;


-- Provider IDs are scoped to a connection, never shared across providers.
create table public.accounting_customer_mappings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  connection_id uuid not null,
  customer_id uuid not null,
  external_customer_id text not null
    check (char_length(btrim(external_customer_id)) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  foreign key (connection_id, organization_id)
    references public.accounting_connections(id, organization_id)
    on delete cascade,
  foreign key (customer_id, organization_id)
    references public.customers(id, organization_id),

  unique (connection_id, external_customer_id),
  unique (connection_id, customer_id)
);

create index accounting_customer_mappings_org_idx
  on public.accounting_customer_mappings (organization_id);

alter table public.accounting_customer_mappings enable row level security;

create policy accounting_customer_mappings_select
on public.accounting_customer_mappings
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.accounting_customer_mappings to authenticated;


create table public.accounting_invoice_mappings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  connection_id uuid not null,
  invoice_id uuid not null,
  external_invoice_id text not null
    check (char_length(btrim(external_invoice_id)) between 1 and 200),
  external_updated_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  foreign key (connection_id, organization_id)
    references public.accounting_connections(id, organization_id)
    on delete cascade,
  foreign key (invoice_id, organization_id)
    references public.invoices(id, organization_id),

  unique (connection_id, external_invoice_id),
  unique (connection_id, invoice_id),
  unique (invoice_id)
);

create index accounting_invoice_mappings_org_idx
  on public.accounting_invoice_mappings (organization_id);

alter table public.accounting_invoice_mappings enable row level security;

create policy accounting_invoice_mappings_select
on public.accounting_invoice_mappings
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.accounting_invoice_mappings to authenticated;

-- No direct browser writes to accounting connections or mappings.
-- Server-side authorization and sync operations will be added separately.

-- Explicitly restrict all accounting writes to privileged server operations.
-- RLS remains enabled on every accounting table.
revoke insert, update, delete on public.accounting_connections
  from public, anon, authenticated;

revoke insert, update, delete on public.accounting_customer_mappings
  from public, anon, authenticated;

revoke insert, update, delete on public.accounting_invoice_mappings
  from public, anon, authenticated;

revoke all on public.accounting_credentials
  from public, anon, authenticated;
