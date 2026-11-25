-- Final read-only validation after claim, before Gmail submission.
-- Does not authorize activation or send email.
create function public.validate_claimed_automatic_delivery(
  target_delivery_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  r record;
  v_eligible boolean;
  v_reasons text[];
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Not authorized';
  end if;

  select md.id, md.organization_id, md.case_id, md.draft_id,
         md.connection_id, md.sender_email, md.recipient_email,
         cc.status as case_status, cc.next_follow_up_at,
         cc.last_contact_at, cc.invoice_id,
         i.status as invoice_status, i.outstanding_amount,
         i.invoice_number, i.currency, i.due_date,
         i.customer_id, cu.email as customer_email,
         d.subject, d.body
  into r
  from public.collection_message_deliveries md
  join public.collection_cases cc
    on cc.id = md.case_id
   and cc.organization_id = md.organization_id
  join public.invoices i
    on i.id = cc.invoice_id
   and i.organization_id = cc.organization_id
  join public.customers cu
    on cu.id = i.customer_id
   and cu.organization_id = i.organization_id
  join public.collection_message_drafts d
    on d.id = md.draft_id
   and d.case_id = md.case_id
   and d.organization_id = md.organization_id
  where md.id = target_delivery_id
    and md.origin = 'automatic'
    and md.status = 'sending'
    and md.requested_by is null
    and md.gmail_message_id is null
    and d.origin = 'automatic'
    and d.status = 'draft'
    and d.created_by is null
    and d.approved_by is null
    and d.approved_at is null;

  if not found then
    return false;
  end if;

  if r.invoice_status is distinct from 'open'
     or r.outstanding_amount <= 0
     or r.due_date >= (now() at time zone 'UTC')::date
     or r.case_status not in
       ('not_contacted', 'follow_up_due', 'awaiting_reply')
     or r.next_follow_up_at > now()
     or length(btrim(r.subject)) = 0
     or length(btrim(r.body)) = 0
     or length(r.recipient_email) not between 3 and 320
     or r.recipient_email !~
       '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
     or length(r.sender_email) not between 3 and 320
     or r.sender_email !~
       '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  then
    return false;
  end if;

  if not exists (
    select 1
    from public.collection_automatic_draft_snapshots s
    where s.draft_id = r.draft_id
      and s.organization_id = r.organization_id
      and s.invoice_id = r.invoice_id
      and s.customer_id = r.customer_id
      and s.invoice_number = r.invoice_number
      and s.outstanding_amount = r.outstanding_amount
      and s.currency = r.currency
      and s.due_date = r.due_date
      and s.recipient_email = lower(btrim(r.customer_email))
      and s.recipient_email = r.recipient_email
  ) then
    return false;
  end if;

  if not exists (
    select 1
    from public.collection_automation_settings s
    where s.organization_id = r.organization_id
      and s.enabled = true
  ) then
    return false;
  end if;

  if exists (
    select 1 from public.invoice_disputes x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.status in ('open', 'under_review')
  ) or exists (
    select 1 from public.payment_commitments x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.status = 'pending'
  ) or exists (
    select 1 from public.customer_email_replies x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.review_status = 'pending'
  ) or exists (
    select 1 from public.collection_activities x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.activity_type = 'customer_reply'
      and x.occurred_at >=
        coalesce(r.last_contact_at, '-infinity'::timestamptz)
  ) then
    return false;
  end if;

  -- The worker's own sending record is expected; any other
  -- uncertain delivery must still block submission.
  if exists (
    select 1
    from public.collection_message_deliveries x
    where x.organization_id = r.organization_id
      and x.case_id = r.case_id
      and x.id <> target_delivery_id
      and (
        x.status in ('sending', 'unknown')
        or (x.origin = 'automatic' and x.status = 'failed')
      )
  ) then
    return false;
  end if;

  -- Reuse preflight for its remaining safeguards, excluding only
  -- the worker's own expected 'uncertain_delivery' reason.
  select p.eligible, p.reasons
  into v_eligible, v_reasons
  from public.preview_automatic_delivery_preflight(r.case_id) p;

  if v_reasons is null
     or exists (
       select 1
       from unnest(v_reasons) reason
       where reason <> 'uncertain_delivery'
     )
     or not ('uncertain_delivery' = any(v_reasons))
  then
    return false;
  end if;

  -- Exactly one healthy eligible sender, matching the claim.
  if (
    select count(*)
    from public.company_email_connections c
    join public.gmail_reply_sync_state gs
      on gs.connection_id = c.id
     and gs.organization_id = c.organization_id
    where c.organization_id = r.organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and gs.sync_status = 'healthy'
      and gs.last_success_at >= now() - interval '15 minutes'
      and lower(btrim(c.email_address)) ~
        '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
  ) <> 1 then
    return false;
  end if;

  if not exists (
    select 1
    from public.company_email_connections c
    join public.gmail_reply_sync_state gs
      on gs.connection_id = c.id
     and gs.organization_id = c.organization_id
    where c.id = r.connection_id
      and c.organization_id = r.organization_id
      and c.provider = 'google'
      and c.status = 'connected'
      and c.gmail_read_enabled = true
      and lower(btrim(c.email_address)) = r.sender_email
      and gs.sync_status = 'healthy'
      and gs.last_success_at >= now() - interval '15 minutes'
  ) then
    return false;
  end if;

  return true;
end;
$function$;

revoke all on function public.validate_claimed_automatic_delivery(uuid)
  from public, anon, authenticated;

grant execute on function public.validate_claimed_automatic_delivery(uuid)
  to service_role;
