-- Enforce invoice-level accounting freshness in the automation queue.
-- Preserve existing queue inspection history and delivery safeguards.

-- Align queue mailbox eligibility with automatic delivery claims.
-- Reject ambiguous mailbox configurations and missing authorization.
-- Does not activate automatic sending.

-- Filter automatic queue candidates before preparation or claim.
-- No messages are sent and automation remains opt-in.

-- Enforce conservative follow-up intervals in the dry-run queue.
-- This does not activate automation, authorize messages, or send email.
-- Gentle: 14 days; recommended: 7 days; persistent: 3 days.
-- A future delivery claim must independently recheck these conditions.
-- Fix the email pattern in the queue refresh. A bracketed dot avoids
-- ambiguous backslash escaping in PostgreSQL regular expressions.
create or replace function public.refresh_collection_automation_queue()
returns table (candidates integer, blocked integer)
language plpgsql security definer set search_path = ''
as $$
declare candidate_count integer; blocked_count integer;
begin
  if (select auth.role()) is distinct from 'service_role' then raise exception 'Not authorized'; end if;
  perform pg_advisory_xact_lock(hashtext('recensa-automation-queue-refresh'));
  update public.collection_automation_queue set state='blocked',last_checked_at=now()
    where state <> 'blocked';
  insert into public.collection_automation_queue
    (case_id,organization_id,queued_at,last_checked_at,state)
  select cc.id,cc.organization_id,now(),now(),'candidate'
  from public.collection_cases cc
  join public.invoices i on i.id=cc.invoice_id and i.organization_id=cc.organization_id
  join public.customers cu on cu.id=i.customer_id and cu.organization_id=i.organization_id
  where exists (
    select 1 from public.collection_automation_settings s
    where s.organization_id=cc.organization_id and s.enabled=true
  )
    and cc.status in ('not_contacted','follow_up_due','awaiting_reply')
    and i.status='open' and i.outstanding_amount>0
    and i.due_date < (now() at time zone 'UTC')::date
    and (cc.next_follow_up_at is null or cc.next_follow_up_at<=now())
    and cu.email is not null and length(trim(cu.email)) between 3 and 320
    and trim(cu.email) ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
    and not exists (select 1 from public.invoice_disputes d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.status in ('open','under_review'))
    and not exists (select 1 from public.payment_commitments p
      where p.organization_id=cc.organization_id and p.case_id=cc.id
        and p.status='pending')
    -- A conservative minimum interval between any two contacts, including manual ones.
    -- Defaults to seven days until the organization chooses a cadence.
    and (cc.last_contact_at is null or cc.last_contact_at <= now() -
      case coalesce((select p.frequency from public.collection_preferences p
                      where p.organization_id=cc.organization_id), 'recommended')
        when 'gentle' then interval '14 days'
        when 'persistent' then interval '3 days'
        else interval '7 days'
      end)
    -- Never schedule another message while a previously delivered reminder is
    -- newer than the minimum cadence, even if last_contact_at was not updated.
    and not exists (
      select 1 from public.collection_message_deliveries delivered
      where delivered.organization_id=cc.organization_id and delivered.case_id=cc.id
        and delivered.status='sent'
        and delivered.completed_at > now() -
          case coalesce((select p.frequency from public.collection_preferences p
                          where p.organization_id=cc.organization_id), 'recommended')
            when 'gentle' then interval '14 days'
            when 'persistent' then interval '3 days'
            else interval '7 days'
          end
    )
    and not exists (select 1 from public.collection_message_deliveries d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.status in ('sending','unknown'))
    and not exists (
      select 1 from public.collection_message_deliveries d
      where d.organization_id=cc.organization_id and d.case_id=cc.id
        and d.origin='automatic' and d.status='failed'
    )
    and not exists (
      select 1 from public.customer_email_replies r
      where r.organization_id=cc.organization_id and r.case_id=cc.id
        and r.review_status='pending'
    )
    and not exists (select 1 from public.collection_activities a
      where a.organization_id=cc.organization_id and a.case_id=cc.id
        and a.activity_type='customer_reply'
        and a.occurred_at>=coalesce(cc.last_contact_at,'-infinity'::timestamptz))
    -- Require this invoice to be present in the latest successful
    -- accounting snapshot, not merely a recently synced connection.
    and exists (
      select 1
      from public.accounting_invoice_mappings m
      join public.accounting_connections a
        on a.id = m.connection_id
        and a.organization_id = m.organization_id
      where m.invoice_id = i.id
        and m.organization_id = cc.organization_id
        and a.provider = 'quickbooks'
        and a.status = 'connected'
        and a.last_sync_error is null
        and a.last_sync_completed_at >= now() - interval '1 hour'
        and a.last_sync_completed_at <= now()
        and m.last_synced_at = a.last_sync_completed_at
    )
    -- Require exactly one connected, read-enabled Gmail mailbox.
    and (
      select count(*)
      from public.company_email_connections c
      where c.organization_id=cc.organization_id
        and c.provider='google'
        and c.status='connected'
        and c.gmail_read_enabled=true
    ) = 1
    and exists (select 1 from public.company_email_connections c
      join public.gmail_reply_sync_state s on s.connection_id=c.id
      where c.organization_id=cc.organization_id
        and c.provider='google' and c.status='connected'
        and c.gmail_read_enabled=true and s.sync_status='healthy'
        and s.last_success_at>=now()-interval '15 minutes')
  on conflict (case_id) do update
    set state='candidate',last_checked_at=now();
  select count(*)::integer into candidate_count from public.collection_automation_queue
    where state='candidate';
  select count(*)::integer into blocked_count from public.collection_automation_queue
    where state='blocked';
  return query select candidate_count,blocked_count;
end;
$$;



revoke all on function public.refresh_collection_automation_queue()
from public, anon, authenticated;

grant execute on function public.refresh_collection_automation_queue()
to service_role;
