-- Remove the exact payment commitment security test records.
-- Preserve the underlying DEMO-1001 invoice.

do $$
declare
  target_org uuid := '613f2d35-ca0d-4190-8f63-695a3cf1f0de';
  target_invoice uuid := 'a7f8f703-26f8-4a70-800f-fd4a6eac9971';
  target_case uuid := '5dae5ff3-4727-4c09-a259-50260f392ff9';
  target_commitment uuid := 'fdcef8bb-1689-42ff-88a6-d6ae98787aaa';
begin
  if not exists (
    select 1
    from public.collection_cases cc
    join public.invoices i
      on i.id = cc.invoice_id
      and i.organization_id = cc.organization_id
    join public.payment_commitments pc
      on pc.case_id = cc.id
      and pc.organization_id = cc.organization_id
    where cc.id = target_case
      and cc.organization_id = target_org
      and cc.status = 'payment_promised'
      and i.id = target_invoice
      and i.invoice_number = 'DEMO-1001'
      and pc.id = target_commitment
      and pc.amount = 100.00
      and pc.currency = 'USD'
      and pc.status = 'pending'
      and pc.notes = 'Security test commitment'
  ) then
    raise exception 'Payment test relationship verification failed';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
      and activity_type = 'payment_update'
  ) <> 1 then
    raise exception 'Expected payment activity not found';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
  ) <> 1 then
    raise exception 'Unexpected activities found; cleanup aborted';
  end if;

  if (
    select count(*)
    from public.payment_commitments
    where case_id = target_case
      and organization_id = target_org
  ) <> 1 then
    raise exception 'Unexpected commitments found; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.invoice_disputes
    where case_id = target_case
      and organization_id = target_org
  ) then
    raise exception 'Dispute exists; cleanup aborted';
  end if;

  delete from public.collection_activities
  where case_id = target_case
    and organization_id = target_org;

  delete from public.payment_commitments
  where id = target_commitment
    and organization_id = target_org;

  delete from public.collection_cases
  where id = target_case
    and organization_id = target_org;
end;
$$;
