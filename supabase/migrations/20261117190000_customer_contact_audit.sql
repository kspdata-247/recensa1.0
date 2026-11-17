-- Audit customer contact changes, regardless of which application workflow
-- performs the update. Audit writes occur in the same transaction.

create table public.customer_contact_audit (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  changed_by uuid references auth.users(id),
  changed_at timestamptz not null default now(),
  old_contact_name text,
  new_contact_name text,
  old_email text,
  new_email text,
  old_phone text,
  new_phone text,
  constraint customer_contact_audit_customer_fk
    foreign key (customer_id, organization_id)
    references public.customers(id, organization_id)
    on delete cascade
);

create index customer_contact_audit_customer_idx
  on public.customer_contact_audit (organization_id, customer_id, changed_at desc);

alter table public.customer_contact_audit enable row level security;

create policy customer_contact_audit_select
  on public.customer_contact_audit
  for select to authenticated
  using (public.is_organization_member(organization_id));

grant select on public.customer_contact_audit to authenticated;

create function public.audit_customer_contact_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (
    old.contact_name is distinct from new.contact_name
    or old.email is distinct from new.email
    or old.phone is distinct from new.phone
  ) then
    insert into public.customer_contact_audit (
      organization_id, customer_id, changed_by,
      old_contact_name, new_contact_name,
      old_email, new_email,
      old_phone, new_phone
    ) values (
      new.organization_id, new.id, (select auth.uid()),
      old.contact_name, new.contact_name,
      old.email, new.email,
      old.phone, new.phone
    );
  end if;

  return new;
end;
$$;

revoke all on function public.audit_customer_contact_change()
  from public, anon, authenticated;

create trigger customers_contact_audit_trigger
after update of contact_name, email, phone on public.customers
for each row
execute function public.audit_customer_contact_change();
