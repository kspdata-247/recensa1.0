-- Explicit attribution for future automatic collection messages.
-- Schema-only: does not create drafts, claim deliveries, or send emails.

alter table public.collection_message_drafts
  add column origin text not null default 'manual'
  check (origin in ('manual', 'automatic'));

alter table public.collection_message_deliveries
  add column origin text not null default 'manual'
  check (origin in ('manual', 'automatic'));

alter table public.collection_message_drafts
  alter column created_by drop not null;

alter table public.collection_message_deliveries
  alter column requested_by drop not null;

alter table public.collection_message_drafts
  drop constraint collection_message_drafts_approval_check;

alter table public.collection_message_drafts
  add constraint collection_message_drafts_attribution_check
  check (
    (
      origin = 'manual'
      and created_by is not null
      and (
        (status = 'draft'
          and approved_by is null
          and approved_at is null)
        or
        (status = 'approved'
          and approved_by is not null
          and approved_at is not null)
      )
    )
    or
    (
      origin = 'automatic'
      and created_by is null
      and approved_by is null
      and approved_at is null
      and status = 'draft'
    )
  );

alter table public.collection_message_deliveries
  add constraint collection_message_deliveries_attribution_check
  check (
    (origin = 'manual' and requested_by is not null)
    or
    (origin = 'automatic' and requested_by is null)
  );

-- Automatic drafts cannot be represented as manually approved.
-- Future automated claims will use a separate, service-role-only function.
