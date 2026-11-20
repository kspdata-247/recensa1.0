-- Read-only candidate preview. No message generation, queue mutation, or delivery.
create or replace function public.preview_collection_automation_candidates(
  target_organization_id uuid,
  as_of timestamptz default now()
)
returns table (
  case_id uuid,
  invoice_id uuid,
  invoice_number text,
  due_date date,
  next_follow_up_at timestamptz,
  reason text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null or not exists (
    select 1 from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner','admin')
  ) then
    raise exception 'Not authorized';
  end if;
  if as_of > now() + interval '1 minute' or as_of < now() - interval '1 day' then
    raise exception 'Invalid preview time';
  end if;

  return query
  select cc.id, i.id, i.invoice_number::text, i.due_date,
    cc.next_follow_up_at,
    case when cc.next_follow_up_at is null then 'overdue_no_schedule'
         else 'scheduled_follow_up_due' end
  from public.collection_cases cc
  join public.invoices i on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  join public.customers cu on cu.id = i.customer_id
    and cu.organization_id = i.organization_id
  where cc.organization_id = target_organization_id
    and cc.status not in ('disputed','resolved','payment_promised')
    and i.status = 'open'
    and i.outstanding_amount > 0
    and i.due_date < (as_of at time zone 'UTC')::date
    and (cc.next_follow_up_at is null or cc.next_follow_up_at <= as_of)
    and cu.email is not null
    and length(trim(cu.email)) between 3 and 320
    and trim(cu.email) ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
    and not exists (
      select 1 from public.invoice_disputes d
      where d.organization_id = cc.organization_id and d.case_id = cc.id
        and d.status in ('open','under_review')
    )
    and not exists (
      select 1 from public.payment_commitments p
      where p.organization_id = cc.organization_id and p.case_id = cc.id
        and p.status = 'pending'
    )
    and not exists (
      select 1 from public.collection_message_deliveries d
      where d.organization_id = cc.organization_id and d.case_id = cc.id
        and d.status in ('sending','unknown')
    )
  order by coalesce(cc.next_follow_up_at, as_of), i.due_date, cc.id
  limit 100;
end;
$$;
revoke all on function public.preview_collection_automation_candidates(uuid,timestamptz)
from public, anon;
grant execute on function public.preview_collection_automation_candidates(uuid,timestamptz)
to authenticated;
