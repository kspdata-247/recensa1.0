-- Restrict customer updates to organization owners and admins.
-- Existing read and import permissions remain unchanged.

drop policy if exists customers_update on public.customers;

create policy customers_update
on public.customers
for update
to authenticated
using (
  exists (
    select 1
    from public.organization_members m
    where m.organization_id = customers.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  )
)
with check (
  exists (
    select 1
    from public.organization_members m
    where m.organization_id = customers.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  )
);
