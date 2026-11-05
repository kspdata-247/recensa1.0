-- All invoice writes must pass through authorized database functions.
-- Keep organization-scoped SELECT access.
-- Existing security-definer imports and payment RPCs remain available.

drop policy if exists invoices_insert on public.invoices;
drop policy if exists invoices_update on public.invoices;
drop policy if exists invoices_delete on public.invoices;

revoke insert, update, delete
on table public.invoices
from anon, authenticated, public;

grant select on table public.invoices to authenticated;

-- Explicitly protect payment ledger and reversal records from
-- direct changes by application roles.
revoke insert, update, delete
on table public.invoice_payments
from anon, authenticated, public;

revoke insert, update, delete
on table public.invoice_payment_reversals
from anon, authenticated, public;

grant select
on table public.invoice_payments,
         public.invoice_payment_reversals
to authenticated;
