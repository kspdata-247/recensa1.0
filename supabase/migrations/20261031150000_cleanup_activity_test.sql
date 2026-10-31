-- Remove exact fictional collection activity test records.
-- No new application permissions are granted.

do $$
declare
  target_org uuid := '613f2d35-ca0d-4190-8f63-695a3cf1f0de';
  target_customer uuid := '04e75066-8cd9-4980-83ff-74723eceae23';
  target_invoice uuid := 'e67ce152-b34d-4b97-9e0e-87d912cdc739';
  target_case uuid := '55ed68bd-abf8-4cef-bae4-eb68bbfb8647';
begin
  if not exists (
    select 1
    from public.collection_cases cc
    join public.invoices i
      on i.id = cc.invoice_id
      and i.organization_id = cc.organization_id
    join public.customers c
      on c.id = i.customer_id
      and c.organization_id = i.organization_id
    where cc.id = target_case
      and cc.organization_id = target_org
      and i.id = target_invoice
      and c.id = target_customer
      and c.name = 'Collection Activity Test'
      and i.invoice_number like 'ACT-%-001'
  ) then
    raise exception 'Activity test relationship verification failed';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
  ) <> 2 then
    raise exception 'Unexpected number of test activities; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
      and (
        (activity_type = 'internal_note'
          and content = 'Customer account reviewed.')
        or
        (activity_type = 'manual_contact'
          and content = 'Called customer about outstanding invoice.')
      ) is not true
  ) then
    raise exception 'Unexpected activity content; cleanup aborted';
  end if;

  if exists (
    select 1 from public.payment_commitments
    where case_id = target_case
  ) or exists (
    select 1 from public.invoice_disputes
    where case_id = target_case
  ) then
    raise exception 'Related workflow records exist; cleanup aborted';
  end if;

  if (
    select count(*) from public.invoices
    where customer_id = target_customer
  ) <> 1 then
    raise exception 'Customer has unexpected invoices; cleanup aborted';
  end if;

  delete from public.collection_activities
  where case_id = target_case
    and organization_id = target_org;

  delete from public.collection_cases
  where id = target_case
    and organization_id = target_org;

  delete from public.invoices
  where id = target_invoice
    and organization_id = target_org;

  delete from public.customers
  where id = target_customer
    and organization_id = target_org;
end;
$$;
