create or replace function public.recover_stale_automatic_collection_draft(
  target_case_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_organization_id uuid;
  v_invoice_id uuid;
  v_draft_id uuid;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  -- Serialize recovery with preparation, claims, and invoice updates.
  select cc.organization_id, i.id
  into v_organization_id, v_invoice_id
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
   and i.organization_id = cc.organization_id
  where cc.id = target_case_id
  for update of cc, i;

  if not found then
    raise exception 'Collection case not found';
  end if;

  -- Select an unclaimed draft without locking a subquery.
  select d.id
  into v_draft_id
  from public.collection_message_drafts d
  where d.organization_id = v_organization_id
    and d.case_id = target_case_id
    and d.origin = 'automatic'
    and not exists (
      select 1
      from public.collection_message_deliveries md
      where md.draft_id = d.id
    )
  order by d.created_at, d.id
  limit 1;

  if v_draft_id is null then
    return false;
  end if;

  -- Lock the selected draft before inspecting or deleting it.
  perform 1
  from public.collection_message_drafts d
  where d.id = v_draft_id
    and d.organization_id = v_organization_id
    and d.case_id = target_case_id
    and d.origin = 'automatic'
  for update;

  if not found then
    return false;
  end if;

  -- Recheck after acquiring the lock.
  if exists (
    select 1
    from public.collection_message_deliveries md
    where md.draft_id = v_draft_id
  ) then
    return false;
  end if;

  -- A valid snapshot must never be removed.
  if exists (
    select 1
    from public.collection_automatic_draft_snapshots s
    join public.invoices i
      on i.id = s.invoice_id
     and i.organization_id = s.organization_id
    join public.customers cu
      on cu.id = i.customer_id
     and cu.organization_id = i.organization_id
    where s.draft_id = v_draft_id
      and s.organization_id = v_organization_id
      and s.invoice_id = v_invoice_id
      and s.customer_id = i.customer_id
      and s.invoice_number = i.invoice_number
      and s.outstanding_amount = i.outstanding_amount
      and s.currency = i.currency
      and s.due_date = i.due_date
      and s.recipient_email = lower(btrim(cu.email))
  ) then
    return false;
  end if;

  -- Recheck the delivery relationship before deleting.
  delete from public.collection_message_drafts d
  where d.id = v_draft_id
    and d.organization_id = v_organization_id
    and d.case_id = target_case_id
    and d.origin = 'automatic'
    and not exists (
      select 1
      from public.collection_message_deliveries md
      where md.draft_id = d.id
    );

  return found;
end;
$function$;

revoke all on function public.recover_stale_automatic_collection_draft(uuid)
  from public, anon, authenticated;

grant execute on function public.recover_stale_automatic_collection_draft(uuid)
  to service_role;
