-- Remove the exact fictional records from the collection-case security test.
-- This migration does not grant any new permissions.

do $$
declare
  target_customer uuid := '14e47d86-bc66-4d5d-aa59-b1d20f17eab6';
  target_case uuid := '6fb23130-1879-498d-91f3-6556d65bd877';
  overdue_invoice uuid := '5f1d3e71-f622-401f-a6b7-a308311681b8';
  future_invoice uuid := '3815b43a-011c-468b-a4d9-b9c912cdd25f';
begin
  -- Abort rather than delete anything if the records do not match
  -- the exact expected test relationship.
  if not exists (
    select 1
    from public.collection_cases cc
    join public.invoices i on i.id = cc.invoice_id
    join public.customers c on c.id = i.customer_id
    where cc.id = target_case
      and i.id = overdue_invoice
      and c.id = target_customer
      and c.name = 'Collection Security Test'
  ) then
    raise exception 'Test record verification failed; cleanup aborted';
  end if;

  if not exists (
    select 1
    from public.invoices
    where id = future_invoice
      and customer_id = target_customer
  ) then
    raise exception 'Future invoice verification failed; cleanup aborted';
  end if;

  delete from public.collection_cases
  where id = target_case;

  delete from public.invoices
  where id in (overdue_invoice, future_invoice);

  delete from public.customers
  where id = target_customer;
end;
$$;
