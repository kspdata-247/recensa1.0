-- Append-only payment reversals.
-- Original payment records remain unchanged.
-- No customer communication is triggered.

create table public.invoice_payment_reversals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null
    references public.organizations(id) on delete cascade,
  payment_id uuid not null unique
    references public.invoice_payments(id),
  reason text not null
    check (char_length(btrim(reason)) between 5 and 2000),
  reversed_by uuid not null references auth.users(id),
  reversed_at timestamptz not null default now()
);

create index invoice_payment_reversals_org_idx
  on public.invoice_payment_reversals (organization_id, payment_id);

alter table public.invoice_payment_reversals enable row level security;

create policy invoice_payment_reversals_select
on public.invoice_payment_reversals
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.invoice_payment_reversals to authenticated;

create function public.reverse_invoice_payment(
  target_organization_id uuid,
  target_payment_id uuid,
  reversal_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := (select auth.uid());
  clean_reason text := nullif(btrim(reversal_reason), '');
  payment_record record;
  invoice_record record;
  case_record record;
  reversal_id uuid;
  restored_balance numeric(18,2);
begin
  if actor_id is null or not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = actor_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to reverse payments';
  end if;

  if clean_reason is null
     or char_length(clean_reason) not between 5 and 2000 then
    raise exception 'Reversal reason must contain 5 to 2000 characters';
  end if;

  select id, invoice_id, amount, currency, payment_reference
  into payment_record
  from public.invoice_payments
  where id = target_payment_id
    and organization_id = target_organization_id;

  if not found then
    raise exception 'Payment not found';
  end if;

  -- Use the same invoice-first locking order as payment recording.
  select id, status, total_amount, outstanding_amount
  into invoice_record
  from public.invoices
  where id = payment_record.invoice_id
    and organization_id = target_organization_id
  for update;

  if not found or invoice_record.status = 'void' then
    raise exception 'Invoice unavailable for reversal';
  end if;

  if exists (
    select 1
    from public.invoice_payment_reversals r
    where r.payment_id = target_payment_id
  ) then
    raise exception 'Payment already reversed';
  end if;

  restored_balance :=
    invoice_record.outstanding_amount + payment_record.amount;

  if restored_balance > invoice_record.total_amount then
    raise exception 'Reversal would exceed invoice total; reconcile the invoice first';
  end if;

  select id, status
  into case_record
  from public.collection_cases
  where invoice_id = payment_record.invoice_id
    and organization_id = target_organization_id
  for update;

  if case_record.id is not null then
    if exists (
      select 1 from public.invoice_disputes d
      where d.organization_id = target_organization_id
        and d.case_id = case_record.id
        and d.status in ('open', 'under_review')
    ) or exists (
      select 1 from public.payment_commitments pc
      where pc.organization_id = target_organization_id
        and pc.case_id = case_record.id
        and pc.status = 'pending'
    ) then
      raise exception 'Resolve active disputes or payment commitments before reversal';
    end if;
  end if;

  insert into public.invoice_payment_reversals (
    organization_id, payment_id, reason, reversed_by
  )
  values (
    target_organization_id, target_payment_id, clean_reason, actor_id
  )
  returning id into reversal_id;

  update public.invoices
  set outstanding_amount = restored_balance,
      status = 'open'
  where id = invoice_record.id
    and organization_id = target_organization_id;

  if case_record.id is not null then
    if case_record.status = 'resolved' then
      update public.collection_cases
      set status = 'not_contacted',
          next_follow_up_at = null,
          updated_at = now()
      where id = case_record.id
        and organization_id = target_organization_id;
    end if;

    insert into public.collection_activities (
      organization_id, case_id, activity_type, content, created_by
    )
    values (
      target_organization_id,
      case_record.id,
      'payment_update',
      'Payment reversed: ' || payment_record.amount::text ||
      ' ' || payment_record.currency ||
      '. Reference: ' || payment_record.payment_reference ||
      '. Reason: ' || clean_reason ||
      '. Restored balance: ' || restored_balance::text,
      actor_id
    );
  end if;

  return reversal_id;
end;
$$;

revoke all on function public.reverse_invoice_payment(
  uuid, uuid, text
) from public, anon;

grant execute on function public.reverse_invoice_payment(
  uuid, uuid, text
) to authenticated;
