-- Optional primary contact for each customer.
-- Existing customers remain valid.
alter table public.customers
  add column if not exists contact_name text;

alter table public.customers
  add constraint customers_contact_name_length
  check (
    contact_name is null
    or char_length(contact_name) <= 200
  );

-- Extend atomic invoice imports with optional contact names.
-- Existing contact names are never overwritten by CSV imports.

-- Fix UUID aggregation in invoice customer lookup

create or replace function public.import_invoices(
  target_organization_id uuid,
  invoice_rows jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  customer_record_id uuid;
  customer_matches integer;
  customer_name text;
  customer_email text;
  contact_name_value text;
  invoice_number_value text;
  currency_value text;
  total_value numeric;
  outstanding_value numeric;
  issue_value date;
  due_value date;
  imported_count integer := 0;
begin
  if auth.uid() is null or
     not public.is_organization_member(target_organization_id) then
    raise exception 'Not authorized for this organization';
  end if;

  if jsonb_typeof(invoice_rows) is distinct from 'array'
     or jsonb_array_length(invoice_rows) = 0
     or jsonb_array_length(invoice_rows) > 500 then
    raise exception 'Import must contain between 1 and 500 invoices';
  end if;

  for item in select value from jsonb_array_elements(invoice_rows)
  loop
    if jsonb_typeof(item) is distinct from 'object' then
      raise exception 'Invalid invoice record';
    end if;

    customer_name := trim(item->>'customer_name');
    customer_email := nullif(lower(trim(item->>'customer_email')), '');
    contact_name_value := nullif(btrim(item->>'contact_name'), '');
    invoice_number_value := trim(item->>'invoice_number');
    currency_value := upper(coalesce(nullif(trim(item->>'currency'), ''), 'USD'));

    if customer_name is null
       or char_length(customer_name) not between 1 and 200
       or invoice_number_value is null
       or invoice_number_value = ''
       or char_length(invoice_number_value) > 200
       or currency_value !~ '^[A-Z]{3}$' then
      raise exception 'Invalid invoice or customer details';
    end if;

    if contact_name_value is not null and
       char_length(contact_name_value) > 200 then
      raise exception 'Contact name exceeds 200 characters';
    end if;

    if customer_email is not null and
       (char_length(customer_email) > 254 or
        customer_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$') then
      raise exception 'Invalid customer email';
    end if;

    if coalesce(item->>'total_amount', '') !~ '^[0-9]+(\.[0-9]{1,2})?$'
       or coalesce(item->>'outstanding_amount', '') !~ '^[0-9]+(\.[0-9]{1,2})?$' then
      raise exception 'Invalid invoice amounts';
    end if;

    total_value := (item->>'total_amount')::numeric;
    outstanding_value := (item->>'outstanding_amount')::numeric;

    if total_value > 9999999999999999.99
       or outstanding_value > total_value then
      raise exception 'Invoice amount outside permitted range';
    end if;

    if coalesce(item->>'due_date', '') !~ '^\d{4}-\d{2}-\d{2}$'
       or (item->>'issue_date' is not null and
           item->>'issue_date' <> '' and
           item->>'issue_date' !~ '^\d{4}-\d{2}-\d{2}$') then
      raise exception 'Invalid invoice dates';
    end if;

    due_value := (item->>'due_date')::date;
    issue_value := nullif(item->>'issue_date', '')::date;

    if exists (
      select 1 from public.invoices
      where organization_id = target_organization_id
        and invoice_number = invoice_number_value
    ) then
      raise exception 'Invoice % already exists', invoice_number_value;
    end if;

    customer_record_id := null;

    if customer_email is not null then
      select count(*), min(id::text)::uuid
      into customer_matches, customer_record_id
      from public.customers
      where organization_id = target_organization_id
        and lower(email) = customer_email;

      if customer_matches > 1 then
        raise exception 'Multiple customers match email %', customer_email;
      end if;
    end if;

    if customer_record_id is null then
      insert into public.customers (
        organization_id, name, email, contact_name
      )
      values (
        target_organization_id, customer_name, customer_email,
        contact_name_value
      )
      returning id into customer_record_id;
    elsif contact_name_value is not null then
      update public.customers
      set contact_name = contact_name_value
      where id = customer_record_id
        and organization_id = target_organization_id
        and nullif(btrim(contact_name), '') is null;
    end if;

    insert into public.invoices (
      organization_id,
      customer_id,
      invoice_number,
      currency,
      total_amount,
      outstanding_amount,
      issue_date,
      due_date,
      status
    )
    values (
      target_organization_id,
      customer_record_id,
      invoice_number_value,
      currency_value,
      total_value,
      outstanding_value,
      issue_value,
      due_value,
      case when outstanding_value = 0 then 'paid' else 'open' end
    );

    imported_count := imported_count + 1;
  end loop;

  return imported_count;
end;
$$;

revoke all on function public.import_invoices(uuid, jsonb) from public;
revoke all on function public.import_invoices(uuid, jsonb) from anon;
grant execute on function public.import_invoices(uuid, jsonb) to authenticated;
