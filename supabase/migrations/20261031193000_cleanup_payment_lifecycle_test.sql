-- Remove only the verified payment lifecycle test records.
-- Preserve DEMO-1001 and its customer.

do $$
declare
  target_org uuid := '613f2d35-ca0d-4190-8f63-695a3cf1f0de';
  target_invoice uuid := 'a7f8f703-26f8-4a70-800f-fd4a6eac9971';
  target_case uuid := '6511535b-cfed-4ce8-9504-3a4adc6912e6';

  fulfilled_id uuid := 'ce05c919-0a04-4c0f-bbdc-09613e634b0e';
  missed_id uuid := '0dbac3f3-3612-429b-aa0a-6adb3701a715';
  cancelled_id uuid := '9bbc5a72-a9f9-4811-94af-7cac063eb02c';
begin
  -- Verify the collection case belongs to the expected demo invoice.
  if not exists (
    select 1
    from public.collection_cases cc
    join public.invoices i
      on i.id = cc.invoice_id
      and i.organization_id = cc.organization_id
    where cc.id = target_case
      and cc.organization_id = target_org
      and cc.status = 'follow_up_due'
      and i.id = target_invoice
      and i.invoice_number = 'DEMO-1001'
  ) then
    raise exception 'Collection case verification failed';
  end if;

  -- Verify all three commitments have the expected outcomes.
  if (
    select count(*)
    from public.payment_commitments
    where organization_id = target_org
      and case_id = target_case
      and (
        (id = fulfilled_id and status = 'fulfilled')
        or (id = missed_id and status = 'missed')
        or (id = cancelled_id and status = 'cancelled')
      )
  ) <> 3 then
    raise exception 'Payment commitment verification failed';
  end if;

  if (
    select count(*)
    from public.payment_commitments
    where organization_id = target_org
      and case_id = target_case
  ) <> 3 then
    raise exception 'Unexpected payment commitments; cleanup aborted';
  end if;

  -- Three commitment creations and three outcome updates.
  if (
    select count(*)
    from public.collection_activities
    where organization_id = target_org
      and case_id = target_case
      and activity_type = 'payment_update'
  ) <> 6 then
    raise exception 'Payment activity verification failed';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where organization_id = target_org
      and case_id = target_case
  ) <> 6 then
    raise exception 'Unexpected collection activities; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.invoice_disputes
    where organization_id = target_org
      and case_id = target_case
  ) then
    raise exception 'Unexpected invoice dispute; cleanup aborted';
  end if;

  delete from public.collection_activities
  where organization_id = target_org
    and case_id = target_case;

  delete from public.payment_commitments
  where organization_id = target_org
    and case_id = target_case
    and id in (fulfilled_id, missed_id, cancelled_id);

  delete from public.collection_cases
  where organization_id = target_org
    and id = target_case;
end;
$$;
