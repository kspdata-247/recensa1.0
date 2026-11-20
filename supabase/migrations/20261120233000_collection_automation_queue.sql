-- Stage eligible follow-ups for later review and safety testing.
-- This migration does not authorize, draft, approve, or send messages.
create table public.collection_automation_queue (
  case_id uuid primary key,
  organization_id uuid not null,
  queued_at timestamptz not null default now(),
  last_checked_at timestamptz not null default now(),
  state text not null default 'candidate'
    check (state in ('candidate','blocked')),
  constraint automation_queue_case_fk foreign key (case_id, organization_id)
    references public.collection_cases(id, organization_id) on delete cascade
);
create index collection_automation_queue_org_idx
  on public.collection_automation_queue (organization_id, last_checked_at desc);
alter table public.collection_automation_queue enable row level security;
create policy collection_automation_queue_select on public.collection_automation_queue
  for select to authenticated using (public.is_organization_member(organization_id));
grant select on public.collection_automation_queue to authenticated;

-- A service-role-only, atomic, dry-run queue refresh.
-- Explicit activation remains locked and no outgoing communication is possible.
create function public.refresh_collection_automation_queue()
returns table (candidates integer, blocked integer)
language plpgsql security definer set search_path = ''
as $$
declare
  candidate_count integer;
  blocked_count integer;
begin
  if (select auth.role()) <> 'service_role' then
    raise exception 'Not authorized';
  end if;

  -- Serialize concurrent refreshes; do not interfere with delivery claims.
  perform pg_advisory_xact_lock(hashtext('recensa-automation-queue-refresh'));

  -- Re-evaluate all previously staged cases against current accounting and replies.
  update public.collection_automation_queue q
  set state = 'blocked', last_checked_at = now()
  where q.state <> 'blocked';

  -- Only stage overdue, eligible cases in organizations with connected integrations.
  -- No enabled organizations exist until activation is separately unlocked.
  insert into public.collection_automation_queue
    (case_id, organization_id, queued_at, last_checked_at, state)
  select cc.id, cc.organization_id, now(), now(), 'candidate'
  from public.collection_cases cc
  join public.invoices i on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  join public.customers cu on cu.id = i.customer_id
    and cu.organization_id = i.organization_id
  where cc.status in ('not_contacted','follow_up_due','awaiting_reply')
    and i.status = 'open'
    and i.outstanding_amount > 0
    and i.due_date < (now() at time zone 'UTC')::date
    and (cc.next_follow_up_at is null or cc.next_follow_up_at <= now())
    and cu.email is not null
    and length(trim(cu.email)) between 3 and 320
    and trim(cu.email) ~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$'
    and not exists (
      select 1 from public.invoice_disputes d
      where d.organization_id = cc.organization_id and d.case_id = cc.id
        and d.status in ('open','under_review')
    )
    and not exists (
      select 1 from public.payment_commitments p
      where p.organization_id = cc.organization_id and p.case_id = cc.id
        and p.status = 'pending'
    )
    and not exists (
      select 1 from public.collection_message_deliveries d
      where d.organization_id = cc.organization_id and d.case_id = cc.id
        and d.status in ('sending','unknown')
    )
    and not exists (
      select 1 from public.collection_activities a
      where a.organization_id = cc.organization_id and a.case_id = cc.id
        and a.activity_type = 'customer_reply'
        and a.occurred_at >= coalesce(cc.last_contact_at, '-infinity'::timestamptz)
    )
    and exists (
      select 1 from public.accounting_connections a
      where a.organization_id = cc.organization_id and a.provider = 'quickbooks'
        and a.status = 'connected'
        and a.last_sync_completed_at >= now() - interval '1 hour'
    )
    and exists (
      select 1 from public.company_email_connections c
      join public.gmail_reply_sync_state s on s.connection_id = c.id
      where c.organization_id = cc.organization_id
        and c.provider = 'google' and c.status = 'connected'
        and c.gmail_read_enabled = true and s.sync_status = 'healthy'
        and s.last_success_at >= now() - interval '15 minutes'
    )
  on conflict (case_id) do update
    set state = 'candidate', last_checked_at = now();

  select count(*)::integer into candidate_count
  from public.collection_automation_queue where state = 'candidate';
  select count(*)::integer into blocked_count
  from public.collection_automation_queue where state = 'blocked';
  return query select candidate_count, blocked_count;
end;
$$;
revoke all on function public.refresh_collection_automation_queue() from public, anon, authenticated;
grant execute on function public.refresh_collection_automation_queue() to service_role;
