-- Expose cadence filtering separately from the original eligibility checks.
-- Safe diagnostic counts only; no message content and no sends.
-- Drop required because the return table gains two columns.
drop function public.diagnose_collection_automation_queue();
create or replace function public.diagnose_collection_automation_queue()
returns table (
  total_cases bigint, overdue_open bigint, eligible_case_status bigint,
  valid_recipient bigint, due_schedule bigint, no_dispute bigint,
  no_commitment bigint, no_uncertain_delivery bigint, no_unanswered_reply bigint,
  fresh_accounting bigint, fresh_replies bigint, fully_eligible bigint, cadence_ok bigint, fully_eligible_with_cadence bigint
)
language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.role()) <> 'service_role' then raise exception 'Not authorized'; end if;
  return query
  with checks as (
    select
      (
        (cc.last_contact_at is null or cc.last_contact_at <= now() -
          case coalesce((select p.frequency from public.collection_preferences p
                         where p.organization_id=cc.organization_id), 'recommended')
            when 'gentle' then interval '14 days'
            when 'persistent' then interval '3 days'
            else interval '7 days'
          end)
        and not exists (
          select 1 from public.collection_message_deliveries delivered
          where delivered.organization_id=cc.organization_id
            and delivered.case_id=cc.id and delivered.status='sent'
            and delivered.completed_at > now() -
              case coalesce((select p.frequency from public.collection_preferences p
                             where p.organization_id=cc.organization_id), 'recommended')
                when 'gentle' then interval '14 days'
                when 'persistent' then interval '3 days'
                else interval '7 days'
              end
        )
      ) as cadence_ok,
      (i.status='open' and i.outstanding_amount>0
        and i.due_date<(now() at time zone 'UTC')::date) as overdue,
      (cc.status in ('not_contacted','follow_up_due','awaiting_reply')) as case_ok,
      (cu.email is not null and length(trim(cu.email)) between 3 and 320
        and trim(cu.email) ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$') as recipient_ok,
      (cc.next_follow_up_at is null or cc.next_follow_up_at<=now()) as schedule_ok,
      not exists (select 1 from public.invoice_disputes d where d.case_id=cc.id
        and d.organization_id=cc.organization_id and d.status in ('open','under_review')) as dispute_ok,
      not exists (select 1 from public.payment_commitments p where p.case_id=cc.id
        and p.organization_id=cc.organization_id and p.status='pending') as commitment_ok,
      not exists (select 1 from public.collection_message_deliveries d where d.case_id=cc.id
        and d.organization_id=cc.organization_id and d.status in ('sending','unknown')) as delivery_ok,
      not exists (select 1 from public.collection_activities a where a.case_id=cc.id
        and a.organization_id=cc.organization_id and a.activity_type='customer_reply'
        and a.occurred_at>=coalesce(cc.last_contact_at,'-infinity'::timestamptz)) as reply_ok,
      exists (select 1 from public.accounting_connections a
        where a.organization_id=cc.organization_id and a.provider='quickbooks'
        and a.status='connected' and a.last_sync_completed_at>=now()-interval '1 hour') as accounting_ok,
      exists (select 1 from public.company_email_connections c
        join public.gmail_reply_sync_state s on s.connection_id=c.id
        where c.organization_id=cc.organization_id and c.provider='google'
        and c.status='connected' and c.gmail_read_enabled=true
        and s.sync_status='healthy' and s.last_success_at>=now()-interval '15 minutes') as gmail_ok
    from public.collection_cases cc
    join public.invoices i on i.id=cc.invoice_id and i.organization_id=cc.organization_id
    join public.customers cu on cu.id=i.customer_id and cu.organization_id=i.organization_id
  )
  select count(*),count(*) filter(where overdue),count(*) filter(where case_ok),
    count(*) filter(where recipient_ok),count(*) filter(where schedule_ok),
    count(*) filter(where dispute_ok),count(*) filter(where commitment_ok),
    count(*) filter(where delivery_ok),count(*) filter(where reply_ok),
    count(*) filter(where accounting_ok),count(*) filter(where gmail_ok),
    count(*) filter(where overdue and case_ok and recipient_ok and schedule_ok
      and dispute_ok and commitment_ok and delivery_ok and reply_ok
      and accounting_ok and gmail_ok),
    count(*) filter(where cadence_ok),
    count(*) filter(where overdue and case_ok and recipient_ok and schedule_ok
      and dispute_ok and commitment_ok and delivery_ok and reply_ok
      and accounting_ok and gmail_ok and cadence_ok)
  from checks;
end;
$$;
revoke all on function public.diagnose_collection_automation_queue() from public,anon,authenticated;
grant execute on function public.diagnose_collection_automation_queue() to service_role;

