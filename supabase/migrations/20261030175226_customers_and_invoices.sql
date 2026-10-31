-- Recensa: customers and invoices

create table public.customers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 200),
  email text,
  phone text,
  external_id text,
  created_at timestamptz not null default now(),

  unique (id, organization_id)
);

create index customers_organization_idx
  on public.customers (organization_id);

create unique index customers_external_id_idx
  on public.customers (organization_id, external_id)
  where external_id is not null;


create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  invoice_number text not null,
  currency text not null default 'USD'
    check (currency ~ '^[A-Z]{3}$'),
  total_amount numeric(18,2) not null
    check (total_amount >= 0),
  outstanding_amount numeric(18,2) not null
    check (outstanding_amount >= 0),
  issue_date date,
  due_date date not null,
  status text not null default 'open'
    check (status in ('open', 'paid', 'void')),
  external_id text,
  created_at timestamptz not null default now(),

  constraint invoices_balance_valid
    check (outstanding_amount <= total_amount),

  constraint invoices_customer_fk
    foreign key (customer_id, organization_id)
    references public.customers(id, organization_id),

  unique (organization_id, invoice_number)
);

create index invoices_organization_due_idx
  on public.invoices (organization_id, due_date);

create index invoices_customer_idx
  on public.invoices (customer_id);

create unique index invoices_external_id_idx
  on public.invoices (organization_id, external_id)
  where external_id is not null;


-- Row Level Security

alter table public.customers enable row level security;
alter table public.invoices enable row level security;

create policy customers_select
on public.customers
for select to authenticated
using (public.is_organization_member(organization_id));

create policy customers_insert
on public.customers
for insert to authenticated
with check (public.is_organization_member(organization_id));

create policy customers_update
on public.customers
for update to authenticated
using (public.is_organization_member(organization_id))
with check (public.is_organization_member(organization_id));

create policy customers_delete
on public.customers
for delete to authenticated
using (public.is_organization_member(organization_id));


create policy invoices_select
on public.invoices
for select to authenticated
using (public.is_organization_member(organization_id));

create policy invoices_insert
on public.invoices
for insert to authenticated
with check (public.is_organization_member(organization_id));

create policy invoices_update
on public.invoices
for update to authenticated
using (public.is_organization_member(organization_id))
with check (public.is_organization_member(organization_id));

create policy invoices_delete
on public.invoices
for delete to authenticated
using (public.is_organization_member(organization_id));


grant select, insert, update, delete
on public.customers, public.invoices
to authenticated;
