-- Record the invoice state used to prepare an automatic message.
-- Manual drafts do not require a snapshot.

create table public.collection_automatic_draft_snapshots (
  draft_id uuid primary key
    references public.collection_message_drafts(id)
    on delete cascade,

  organization_id uuid not null
    references public.organizations(id)
    on delete cascade,

  invoice_id uuid not null
    references public.invoices(id),

  customer_id uuid not null,
  invoice_number text not null,
  outstanding_amount numeric not null,
  currency text not null,
  due_date date not null,
  recipient_email text not null,

  created_at timestamptz not null default now(),

  constraint automatic_snapshot_positive_balance
    check (outstanding_amount > 0)
);

create index collection_automatic_snapshots_invoice_idx
  on public.collection_automatic_draft_snapshots (
    organization_id, invoice_id
  );

alter table public.collection_automatic_draft_snapshots
  enable row level security;

-- No client-facing policies: only privileged server-side
-- functions should create and read these snapshots.

revoke all on table public.collection_automatic_draft_snapshots
  from anon, authenticated;

grant select, insert on table public.collection_automatic_draft_snapshots
  to service_role;
