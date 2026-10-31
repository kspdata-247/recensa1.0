-- Recensa: collection workflow foundation
-- One case per invoice, scoped to an organization.
-- No automatic communications or triggers.

-- Required for organization-scoped foreign keys.
alter table public.invoices
  add constraint invoices_id_organization_unique
  unique (id, organization_id);

create table public.collection_cases (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  invoice_id uuid not null,
  status text not null default 'not_contacted'
    check (status in (
      'not_contacted',
      'follow_up_due',
      'awaiting_reply',
      'payment_promised',
      'disputed',
      'resolved'
    )),
  next_follow_up_at timestamptz,
  last_contact_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (id, organization_id),
  unique (organization_id, invoice_id),

  constraint collection_cases_invoice_fk
    foreign key (invoice_id, organization_id)
    references public.invoices(id, organization_id)
);

create index collection_cases_org_status_idx
  on public.collection_cases (organization_id, status);

create index collection_cases_next_follow_up_idx
  on public.collection_cases (organization_id, next_follow_up_at)
  where next_follow_up_at is not null;


create table public.collection_activities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  case_id uuid not null,
  activity_type text not null
    check (activity_type in (
      'internal_note',
      'manual_contact',
      'customer_reply',
      'status_change',
      'payment_update',
      'dispute_update'
    )),
  content text not null
    check (char_length(trim(content)) between 1 and 10000),
  created_by uuid references auth.users(id),
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),

  constraint collection_activities_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id)
);

create index collection_activities_case_timeline_idx
  on public.collection_activities (case_id, occurred_at desc);


create table public.payment_commitments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  case_id uuid not null,
  amount numeric(18,2) not null check (amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  promised_date date not null,
  status text not null default 'pending'
    check (status in (
      'pending',
      'fulfilled',
      'missed',
      'cancelled'
    )),
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint payment_commitments_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id)
);

create index payment_commitments_due_idx
  on public.payment_commitments (organization_id, promised_date)
  where status = 'pending';


create table public.invoice_disputes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  case_id uuid not null,
  reason text not null
    check (char_length(trim(reason)) between 1 and 5000),
  status text not null default 'open'
    check (status in ('open', 'under_review', 'resolved', 'rejected')),
  resolution_notes text,
  opened_at timestamptz not null default now(),
  resolved_at timestamptz,

  constraint invoice_disputes_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id)
);

create index invoice_disputes_org_status_idx
  on public.invoice_disputes (organization_id, status);


-- Row Level Security

alter table public.collection_cases enable row level security;
alter table public.collection_activities enable row level security;
alter table public.payment_commitments enable row level security;
alter table public.invoice_disputes enable row level security;

-- Read access is limited to members of the owning organization.

create policy collection_cases_select
on public.collection_cases
for select to authenticated
using (public.is_organization_member(organization_id));

create policy collection_activities_select
on public.collection_activities
for select to authenticated
using (public.is_organization_member(organization_id));

create policy payment_commitments_select
on public.payment_commitments
for select to authenticated
using (public.is_organization_member(organization_id));

create policy invoice_disputes_select
on public.invoice_disputes
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on
  public.collection_cases,
  public.collection_activities,
  public.payment_commitments,
  public.invoice_disputes
to authenticated;

-- No direct INSERT, UPDATE or DELETE grants.
-- Workflow mutations will use validated, role-restricted RPC functions.
