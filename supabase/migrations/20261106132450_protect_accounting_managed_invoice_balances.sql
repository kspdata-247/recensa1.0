-- Recensa: protect accounting-managed invoice balances.
-- QuickBooks is the financial source of truth for mapped invoices.

create function public.protect_accounting_managed_invoice_balance()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  managed_invoice_id uuid;
begin
  if tg_table_name = 'invoice_payments' then
    managed_invoice_id := new.invoice_id;

  elsif tg_table_name = 'invoice_payment_reversals' then
    select p.invoice_id
    into managed_invoice_id
    from public.invoice_payments p
    where p.id = new.payment_id
      and p.organization_id = new.organization_id;

  else
    raise exception 'Unsupported payment operation';
  end if;

  -- Serialize against invoice synchronization and mapping changes.
  perform 1
  from public.invoices i
  where i.id = managed_invoice_id
    and i.organization_id = new.organization_id
  for update;

  if exists (
    select 1
    from public.accounting_invoice_mappings m
    where m.invoice_id = managed_invoice_id
      and m.organization_id = new.organization_id
  ) then
    raise exception
      'Payments for accounting-connected invoices must be reconciled in the accounting system';
  end if;

  return new;
end;
$$;

revoke all on function public.protect_accounting_managed_invoice_balance()
from public, anon, authenticated;

create trigger protect_accounting_invoice_payment_insert
before insert on public.invoice_payments
for each row
execute function public.protect_accounting_managed_invoice_balance();

create trigger protect_accounting_invoice_reversal_insert
before insert on public.invoice_payment_reversals
for each row
execute function public.protect_accounting_managed_invoice_balance();

-- Do not silently take accounting ownership of an invoice that
-- already has manually recorded payment history.
create function public.protect_accounting_invoice_mapping()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Use the same invoice lock as payment recording and reversal.
  perform 1
  from public.invoices i
  where i.id = new.invoice_id
    and i.organization_id = new.organization_id
  for update;

  if exists (
    select 1
    from public.invoice_payments p
    where p.invoice_id = new.invoice_id
      and p.organization_id = new.organization_id
  ) then
    raise exception
      'Invoice has manual payment history; reconcile before connecting to accounting';
  end if;

  return new;
end;
$$;

revoke all on function public.protect_accounting_invoice_mapping()
from public, anon, authenticated;

create trigger protect_accounting_invoice_mapping_insert
before insert on public.accounting_invoice_mappings
for each row
execute function public.protect_accounting_invoice_mapping();

create trigger protect_accounting_invoice_mapping_update
before update of invoice_id, organization_id
on public.accounting_invoice_mappings
for each row
execute function public.protect_accounting_invoice_mapping();
