-- Remove exact dispute security-test records.
-- Preserve the original invoice and customer.

do $$
declare
  target_org uuid := '613f2d35-ca0d-4190-8f63-695a3cf1f0de';
  target_invoice uuid := 'a7f8f703-26f8-4a70-800f-fd4a6eac9971';
  target_case uuid := 'ed42109e-131c-45bf-9213-12b5b0e46d2e';
  target_dispute uuid := '08f560b5-5652-4898-ba65-55370d9984e3';
begin
  if not exists (
    select 1
    from public.collection_cases cc
    join public.invoices i
      on i.id = cc.invoice_id
      and i.organization_id = cc.organization_id
    join public.invoice_disputes d
      on d.case_id = cc.id
      and d.organization_id = cc.organization_id
    where cc.id = target_case
      and cc.organization_id = target_org
      and cc.status = 'disputed'
      and i.id = target_invoice
      and i.invoice_number = 'DEMO-1001'
      and d.id = target_dispute
      and d.status = 'open'
      and d.reason = 'Customer disputes the invoice amount.'
  ) then
    raise exception 'Dispute test relationship verification failed';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
      and activity_type = 'dispute_update'
      and content = 'Invoice dispute opened: Customer disputes the invoice amount.'
  ) <> 1 then
    raise exception 'Expected dispute activity not found';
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
    from public.invoice_disputes
    where case_id = target_case
      and organization_id = target_org
  ) <> 1 then
    raise exception 'Unexpected disputes found; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.payment_commitments
    where case_id = target_case
      and organization_id = target_org
  ) then
    raise exception 'Payment commitment exists; cleanup aborted';
  end if;

  delete from public.collection_activities
  where case_id = target_case
    and organization_id = target_org;

  delete from public.invoice_disputes
  where id = target_dispute
    and organization_id = target_org;

  delete from public.collection_cases
  where id = target_case
    and organization_id = target_org;
end;
$$;
