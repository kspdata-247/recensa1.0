-- Remove exact dispute-resolution test records.
-- Preserve the original DEMO-1001 invoice.

do $$
declare
  target_org uuid := '613f2d35-ca0d-4190-8f63-695a3cf1f0de';
  target_invoice uuid := 'a7f8f703-26f8-4a70-800f-fd4a6eac9971';
  target_case uuid := '647fd6a8-3ba1-4c00-a485-c4e4d6b72e9b';
  target_dispute uuid := '91d9cdfc-4f91-4a45-8225-b7800e111390';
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
      and cc.status = 'follow_up_due'
      and i.id = target_invoice
      and i.invoice_number = 'DEMO-1001'
      and d.id = target_dispute
      and d.status = 'resolved'
      and d.reason = 'Customer questions the billed amount.'
      and d.resolution_notes = 'Invoice documentation reviewed and agreed.'
      and d.resolved_at is not null
  ) then
    raise exception 'Dispute resolution test verification failed';
  end if;

  if (
    select count(*)
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
  ) <> 4 then
    raise exception 'Unexpected activity count; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.collection_activities
    where case_id = target_case
      and organization_id = target_org
      and not (
        (activity_type = 'dispute_update'
          and content = 'Invoice dispute opened: Customer questions the billed amount.')
        or
        (activity_type = 'internal_note'
          and content = 'Reviewing supporting invoice documentation.')
        or
        (activity_type = 'dispute_update'
          and content = 'Dispute resolved: Invoice documentation reviewed and agreed.')
        or
        (activity_type = 'manual_contact'
          and content = 'Manual contact after dispute resolution.')
      )
  ) then
    raise exception 'Unexpected activity content; cleanup aborted';
  end if;

  if (
    select count(*)
    from public.invoice_disputes
    where case_id = target_case
      and organization_id = target_org
  ) <> 1 then
    raise exception 'Unexpected dispute count; cleanup aborted';
  end if;

  if exists (
    select 1
    from public.payment_commitments
    where case_id = target_case
      and organization_id = target_org
  ) then
    raise exception 'Payment commitments exist; cleanup aborted';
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
