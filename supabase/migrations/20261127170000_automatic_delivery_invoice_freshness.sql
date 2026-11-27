-- Require invoice-level accounting freshness before automatic delivery.

create or replace function public.preview_automatic_delivery_preflight(target_case_id uuid)
returns table (eligible boolean, reasons text[])
language plpgsql security definer set search_path = ''
as $$
declare
  r record;
  failures text[] := array[]::text[];
  minimum_interval interval;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;
  select cc.id, cc.organization_id, cc.status as case_status,
    cc.last_contact_at, cc.next_follow_up_at,
    i.status as invoice_status, i.outstanding_amount, i.due_date,
    cu.email as recipient,
    coalesce(p.frequency, 'recommended') as frequency
  into r
  from public.collection_cases cc
  join public.invoices i on i.id=cc.invoice_id and i.organization_id=cc.organization_id
  join public.customers cu on cu.id=i.customer_id and cu.organization_id=i.organization_id
  left join public.collection_preferences p on p.organization_id=cc.organization_id
  where cc.id=target_case_id;
  if not found then
    return query select false, array['case_not_found']::text[];
    return;
  end if;
  minimum_interval := case r.frequency
    when 'gentle' then interval '14 days'
    when 'persistent' then interval '3 days'
    else interval '7 days' end;
  if not exists (select 1 from public.collection_automation_settings s
    where s.organization_id=r.organization_id and s.enabled=true) then
    failures:=array_append(failures,'automation_disabled');
  end if;
  if r.invoice_status <> 'open' or r.outstanding_amount <= 0
    or r.due_date >= (now() at time zone 'UTC')::date then
    failures:=array_append(failures,'invoice_not_collectible');
  end if;
  if r.case_status not in ('not_contacted','follow_up_due','awaiting_reply') then
    failures:=array_append(failures,'case_not_eligible');
  end if;
  if r.recipient is null or length(trim(r.recipient)) not between 3 and 320
    or trim(r.recipient) !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$' then
    failures:=array_append(failures,'invalid_recipient');
  end if;
  if r.next_follow_up_at > now() then failures:=array_append(failures,'not_due'); end if;
  if exists (select 1 from public.invoice_disputes d where d.organization_id=r.organization_id
    and d.case_id=r.id and d.status in ('open','under_review')) then
    failures:=array_append(failures,'dispute');
  end if;
  if exists (select 1 from public.payment_commitments p where p.organization_id=r.organization_id
    and p.case_id=r.id and p.status='pending') then
    failures:=array_append(failures,'payment_commitment');
  end if;
  if exists (select 1 from public.collection_activities a where a.organization_id=r.organization_id
    and a.case_id=r.id and a.activity_type='customer_reply'
    and a.occurred_at>=coalesce(r.last_contact_at,'-infinity'::timestamptz)) then
    failures:=array_append(failures,'customer_reply');
  end if;
  if exists (select 1 from public.collection_message_deliveries d where d.organization_id=r.organization_id
    and d.case_id=r.id and d.status in ('sending','unknown')) then
    failures:=array_append(failures,'uncertain_delivery');
  end if;
  if (r.last_contact_at is not null and r.last_contact_at > now()-minimum_interval)
    or exists (select 1 from public.collection_message_deliveries d where d.organization_id=r.organization_id
      and d.case_id=r.id and d.status='sent' and d.completed_at>now()-minimum_interval) then
    failures:=array_append(failures,'contact_too_recent');
  end if;
  -- Require the specific invoice to have been verified in the
  -- latest successful accounting snapshot.
  if not exists (
    select 1
    from public.collection_cases cc
    join public.accounting_invoice_mappings m
      on m.invoice_id = cc.invoice_id
      and m.organization_id = cc.organization_id
    join public.accounting_connections a
      on a.id = m.connection_id
      and a.organization_id = m.organization_id
    where cc.id = target_case_id
      and cc.organization_id = r.organization_id
      and a.provider = 'quickbooks'
      and a.status = 'connected'
      and a.last_sync_error is null
      and a.last_sync_completed_at >= now() - interval '1 hour'
      and a.last_sync_completed_at <= now()
      and m.last_synced_at = a.last_sync_completed_at
  ) then
    failures := array_append(failures, 'stale_accounting');
  end if;
  if not exists (select 1 from public.company_email_connections c
    join public.gmail_reply_sync_state s on s.connection_id=c.id
    where c.organization_id=r.organization_id and c.provider='google'
    and c.status='connected' and c.gmail_read_enabled=true
    and s.sync_status='healthy' and s.last_success_at>=now()-interval '15 minutes') then
    failures:=array_append(failures,'stale_replies');
  end if;
  -- Block unresolved deliveries on other invoices for the same customer.
  if exists (
    select 1
    from public.collection_message_deliveries md
    join public.collection_cases ec
      on ec.id = md.case_id
      and ec.organization_id = md.organization_id
    join public.invoices ei
      on ei.id = ec.invoice_id
      and ei.organization_id = md.organization_id
    join public.collection_cases tc
      on tc.id = target_case_id
      and tc.organization_id = md.organization_id
    join public.invoices ti
      on ti.id = tc.invoice_id
      and ti.organization_id = md.organization_id
    where md.organization_id = r.organization_id
      and md.case_id <> target_case_id
      and ei.customer_id = ti.customer_id
      and md.status in ('sending', 'unknown')
  ) then
    failures := array_append(failures, 'customer_delivery_unresolved');
  end if;

  -- Preflight is deliberately never sufficient to authorize a send:
  -- a locked transactional claim and an approved message are still required.
  return query select cardinality(failures)=0, failures;
end;
$$;

revoke all on function public.preview_automatic_delivery_preflight(uuid)
from public, anon, authenticated;

grant execute on function public.preview_automatic_delivery_preflight(uuid)
to service_role;
