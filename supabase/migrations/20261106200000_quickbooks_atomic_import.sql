create or replace function public.import_quickbooks_snapshot(
  target_connection_id uuid,
  customer_rows jsonb,
  invoice_rows jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  conn record;
  item jsonb;
  customer_id_value uuid;
  invoice_id_value uuid;
  mapped_customer_id uuid;
  external_customer text;
  external_invoice text;
  invoice_number_value text;
  total_value numeric;
  balance_value numeric;
  status_value text;
  inserted_customers integer := 0;
  inserted_invoices integer := 0;
  updated_invoices integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required';
  end if;

  select id, organization_id
    into conn
  from public.accounting_connections
  where id = target_connection_id
    and provider = 'quickbooks'
    and status = 'connected'
  for update;

  if not found then
    raise exception 'Connected QuickBooks account not found';
  end if;

  if jsonb_typeof(customer_rows) is distinct from 'array'
     or jsonb_typeof(invoice_rows) is distinct from 'array'
     or jsonb_array_length(customer_rows) = 0
     or jsonb_array_length(invoice_rows) = 0
     or jsonb_array_length(customer_rows) > 10000
     or jsonb_array_length(invoice_rows) > 10000 then
    raise exception 'Invalid QuickBooks snapshot';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(invoice_rows) r
    group by r->>'DocNumber'
    having count(*) > 1
  ) then
    raise exception 'Duplicate invoice numbers in QuickBooks snapshot';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(customer_rows) r
    group by r->>'Id'
    having count(*) > 1
  ) or exists (
    select 1
    from jsonb_array_elements(invoice_rows) r
    group by r->>'Id'
    having count(*) > 1
  ) then
    raise exception 'Duplicate QuickBooks IDs in snapshot';
  end if;

  for item in select value from jsonb_array_elements(customer_rows)
  loop
    external_customer := nullif(trim(item->>'Id'), '');

    if external_customer is null
       or nullif(trim(coalesce(item->>'DisplayName', item->>'CompanyName')), '') is null then
      raise exception 'Invalid QuickBooks customer';
    end if;

    select customer_id into customer_id_value
    from public.accounting_customer_mappings
    where connection_id = target_connection_id
      and external_customer_id = external_customer;

    if customer_id_value is null then
      insert into public.customers (
        organization_id, name, email, phone
      )
      values (
        conn.organization_id,
        left(trim(coalesce(item->>'DisplayName', item->>'CompanyName')), 200),
        nullif(trim(item#>>'{PrimaryEmailAddr,Address}'), ''),
        nullif(trim(item#>>'{PrimaryPhone,FreeFormNumber}'), '')
      )
      returning id into customer_id_value;

      insert into public.accounting_customer_mappings (
        organization_id, connection_id, customer_id, external_customer_id
      )
      values (
        conn.organization_id, target_connection_id,
        customer_id_value, external_customer
      );

      inserted_customers := inserted_customers + 1;
    else
      update public.customers
      set name = left(trim(coalesce(item->>'DisplayName', item->>'CompanyName')), 200),
          email = coalesce(
            nullif(trim(item#>>'{PrimaryEmailAddr,Address}'), ''),
            email
          ),
          phone = coalesce(
            nullif(trim(item#>>'{PrimaryPhone,FreeFormNumber}'), ''),
            phone
          )
      where id = customer_id_value
        and organization_id = conn.organization_id;
    end if;
  end loop;

  for item in select value from jsonb_array_elements(invoice_rows)
  loop
    external_invoice := nullif(trim(item->>'Id'), '');
    external_customer := nullif(trim(item#>>'{CustomerRef,value}'), '');
    invoice_number_value := nullif(trim(item->>'DocNumber'), '');

    if external_invoice is null
       or external_customer is null
       or invoice_number_value is null
       or nullif(item->>'DueDate', '') is null
       or nullif(item#>>'{CurrencyRef,value}', '') is null
       or nullif(item->>'TotalAmt', '') is null
       or nullif(item->>'Balance', '') is null then
      raise exception 'Incomplete QuickBooks invoice';
    end if;

    select customer_id into mapped_customer_id
    from public.accounting_customer_mappings
    where connection_id = target_connection_id
      and external_customer_id = external_customer;

    if mapped_customer_id is null then
      raise exception 'QuickBooks invoice references an unmapped customer';
    end if;

    total_value := (item->>'TotalAmt')::numeric;
    balance_value := (item->>'Balance')::numeric;

    if total_value <= 0 or balance_value < 0
       or balance_value > total_value
       or round(total_value, 2) <> total_value
       or round(balance_value, 2) <> balance_value
       or length(invoice_number_value) > 200
       or (item#>>'{CurrencyRef,value}') !~ '^[A-Z]{3}$' then
      raise exception 'Invalid QuickBooks invoice values';
    end if;

    if lower(coalesce(item->>'status', '')) in ('void', 'voided')
       or lower(coalesce(item->>'Status', '')) in ('void', 'voided')
       or lower(coalesce(item->>'Voided', 'false')) = 'true'
       or lower(coalesce(item->>'voided', 'false')) = 'true' then
      raise exception 'Voided QuickBooks invoices require separate handling';
    end if;

    status_value := case
      when balance_value = 0 then 'paid'
      else 'open'
    end;

    select invoice_id into invoice_id_value
    from public.accounting_invoice_mappings
    where connection_id = target_connection_id
      and external_invoice_id = external_invoice;

    if invoice_id_value is not null and exists (
      select 1
      from public.invoice_payments
      where invoice_id = invoice_id_value
        and organization_id = conn.organization_id
    ) then
      raise exception 'Accounting-managed invoice has manual payment history';
    end if;

    if invoice_id_value is null then
      insert into public.invoices (
        organization_id, customer_id, invoice_number,
        currency, total_amount, outstanding_amount,
        issue_date, due_date, status
      )
      values (
        conn.organization_id,
        mapped_customer_id,
        invoice_number_value,
        nullif(item#>>'{CurrencyRef,value}', ''),
        total_value,
        balance_value,
        nullif(item->>'TxnDate', '')::date,
        (item->>'DueDate')::date,
        status_value
      )
      returning id into invoice_id_value;

      insert into public.accounting_invoice_mappings (
        organization_id, connection_id, invoice_id,
        external_invoice_id, external_updated_at,
        last_synced_at
      )
      values (
        conn.organization_id, target_connection_id,
        invoice_id_value, external_invoice,
        nullif(item#>>'{MetaData,LastUpdatedTime}', '')::timestamptz,
        now()
      );

      inserted_invoices := inserted_invoices + 1;
    else
      update public.invoices
      set customer_id = mapped_customer_id,
          invoice_number = invoice_number_value,
          currency = nullif(item#>>'{CurrencyRef,value}', ''),
          total_amount = total_value,
          outstanding_amount = balance_value,
          issue_date = nullif(item->>'TxnDate', '')::date,
          due_date = (item->>'DueDate')::date,
          status = status_value
      where id = invoice_id_value
        and organization_id = conn.organization_id;

      update public.accounting_invoice_mappings
      set external_updated_at =
            nullif(item#>>'{MetaData,LastUpdatedTime}', '')::timestamptz,
          last_synced_at = now()
      where connection_id = target_connection_id
        and external_invoice_id = external_invoice;

      updated_invoices := updated_invoices + 1;
    end if;

    -- Reconcile existing collection cases with the accounting balance.
    -- Preserve case history and never initiate customer contact.
    if balance_value = 0 then
      update public.collection_cases
      set status = 'resolved',
          next_follow_up_at = null,
          updated_at = now()
      where organization_id = conn.organization_id
        and invoice_id = invoice_id_value
        and (
          status <> 'resolved'
          or next_follow_up_at is not null
        );
    else
      update public.collection_cases
      set status = 'not_contacted',
          next_follow_up_at = null,
          updated_at = now()
      where organization_id = conn.organization_id
        and invoice_id = invoice_id_value
        and status = 'resolved';
    end if;
  end loop;

  update public.accounting_connections
  set last_sync_started_at = now(),
      last_sync_completed_at = now(),
      last_sync_error = null,
      updated_at = now()
  where id = target_connection_id;

  return jsonb_build_object(
    'customers_created', inserted_customers,
    'invoices_created', inserted_invoices,
    'invoices_updated', updated_invoices
  );
end;
$$;

revoke all on function public.import_quickbooks_snapshot(
  uuid, jsonb, jsonb
) from public, anon, authenticated;

grant execute on function public.import_quickbooks_snapshot(
  uuid, jsonb, jsonb
) to service_role;
