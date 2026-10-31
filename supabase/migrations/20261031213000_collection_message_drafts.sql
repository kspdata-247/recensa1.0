-- Internal collection message drafts.
-- Approval does not send an email.

create table public.collection_message_drafts (
  id uuid primary key default gen_random_uuid(),

  organization_id uuid not null
    references public.organizations(id) on delete cascade,

  case_id uuid not null,

  subject text not null
    check (char_length(trim(subject)) between 1 and 300),

  body text not null
    check (char_length(trim(body)) between 1 and 20000),

  status text not null default 'draft'
    check (status in ('draft', 'approved')),

  created_by uuid not null references auth.users(id),
  approved_by uuid references auth.users(id),
  approved_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint collection_message_drafts_case_fk
    foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id),

  constraint collection_message_drafts_approval_check
    check (
      (status = 'draft'
        and approved_by is null
        and approved_at is null)
      or
      (status = 'approved'
        and approved_by is not null
        and approved_at is not null)
    )
);

create index collection_message_drafts_case_idx
  on public.collection_message_drafts (
    organization_id,
    case_id,
    created_at desc
  );

alter table public.collection_message_drafts
  enable row level security;

create policy collection_message_drafts_select
on public.collection_message_drafts
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.collection_message_drafts
to authenticated;

-- No direct INSERT, UPDATE, DELETE grants.
-- Writes will use dedicated authorized database functions.
