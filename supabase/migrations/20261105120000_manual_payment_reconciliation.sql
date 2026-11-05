-- Recensa: manual payment reconciliation.
-- Payments must not already be included in the invoice's opening balance.
-- No email sending or external payment processing.

create table public.invoice_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  invoice_id uuid not null,
  amount numeric(18,2) not null check (amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  payment_date date not null,
  payment_reference text not null
    check (char_length(btrim(payment_reference)) between 1 and 200),
  notes text
    check (notes is null or char_length(notes) <= 5000),
  recorded_by uuid not null references auth.users(id),
  recorded_at timestamptz not null default now(),

  constraint invoice_payments_invoice_fk
    foreign key (invoice_id, organization_id)
    references public.invoices(id, organization_id),

  constraint invoice_payments_reference_unique
    unique (organization_id, payment_reference)
);

create index invoice_payments_invoice_idx
  on public.invoice_payments (organization_id, invoice_id, recorded_at desc);

alter table public.invoice_payments enable row level security;

create policy invoice_payments_select
on public.invoice_payments
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.invoice_payments to authenticated;

create function public.record_invoice_payment(
  target_organization_id uuid,
  target_invoice_id uuid,
  payment_amount numeric,
  target_payment_date date,
  target_reference text,
  payment_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := (select auth.uid());
  invoice_record record;
  case_record record;
  clean_reference text := nullif(btrim(target_reference), '');
  clean_notes text := nullif(btrim(payment_notes), '');
  new_balance numeric(18,2);
  new_payment_id uuid;
begin
  if actor_id is null or not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = actor_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to record payments';
  end if;

  if payment_amount is null
     or payment_amount <= 0
     or payment_amount > 9999999999999999.99
     or payment_amount <> round(payment_amount, 2) then
    raise exception 'Invalid payment amount';
  end if;

  if target_payment_date is null
     or target_payment_date > (now() at time zone 'UTC')::date then
    raise exception 'Invalid payment date';
  end if;

  if clean_reference is null or char_length(clean_reference) > 200 then
    raise exception 'A payment reference is required (maximum 200 characters)';
  end if;

  if clean_notes is not null and char_length(clean_notes) > 5000 then
    raise exception 'Payment notes exceed 5000 characters';
  end if;

  -- Serialize all payment updates against the invoice.
  select id, status, currency, outstanding_amount
  into invoice_record
  from public.invoices
  where id = target_invoice_id
    and organization_id = target_organization_id
  for update;

  if not found then
    raise exception 'Invoice not found';
  end if;

  if invoice_record.status <> 'open'
     or invoice_record.outstanding_amount <= 0 then
    raise exception 'Invoice is not open for payment';
  end if;

  if payment_amount > invoice_record.outstanding_amount then
    raise exception 'Payment exceeds outstanding balance';
  end if;

  select id, status
  into case_record
  from public.collection_cases
  where invoice_id = target_invoice_id
    and organization_id = target_organization_id
  for update;

  if found then
    if exists (
      select 1 from public.invoice_disputes d
      where d.organization_id = target_organization_id
        and d.case_id = case_record.id
        and d.status in ('open', 'under_review')
    ) then
      raise exception 'Resolve the active dispute before recording payment';
    end if;

    if exists (
      select 1 from public.payment_commitments pc
      where pc.organization_id = target_organization_id
        and pc.case_id = case_record.id
        and pc.status = 'pending'
    ) then
      raise exception 'Record the pending payment commitment outcome first';
    end if;
  end if;

  -- A duplicate reference fails atomically without reducing the balance.
  insert into public.invoice_payments (
    organization_id,
    invoice_id,
    amount,
    currency,
    payment_date,
    payment_reference,
    notes,
    recorded_by
  )
  values (
    target_organization_id,
    target_invoice_id,
    payment_amount,
    invoice_record.currency,
    target_payment_date,
    clean_reference,
    clean_notes,
    actor_id
  )
  returning id into new_payment_id;

  new_balance := invoice_record.outstanding_amount - payment_amount;

  update public.invoices
  set outstanding_amount = new_balance,
      status = case when new_balance = 0 then 'paid' else 'open' end
  where id = target_invoice_id
    and organization_id = target_organization_id;

  if case_record.id is not null then
    if new_balance = 0 then
      update public.collection_cases
      set status = 'resolved',
          next_follow_up_at = null,
          updated_at = now()
      where id = case_record.id
        and organization_id = target_organization_id;
    end if;

    insert into public.collection_activities (
      organization_id,
      case_id,
      activity_type,
      content,
      created_by
    )
    values (
      target_organization_id,
      case_record.id,
      'payment_update',
      'Payment recorded: ' || payment_amount::text || ' ' ||
        invoice_record.currency || '. Reference: ' || clean_reference ||
        '. Remaining balance: ' || new_balance::text ||
        case when clean_notes is not null
          then '. Notes: ' || clean_notes else '' end,
      actor_id
    );
  end if;

  return new_payment_id;
end;
$$;

revoke all on function public.record_invoice_payment(
  uuid, uuid, numeric, date, text, text
) from public, anon;

grant execute on function public.record_invoice_payment(
  uuid, uuid, numeric, date, text, text
) to authenticated;
