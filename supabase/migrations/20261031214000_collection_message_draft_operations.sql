-- Save and approve internal collection message drafts.
-- Neither function sends customer communications.

create or replace function public.save_collection_message_draft(
  target_organization_id uuid,
  target_case_id uuid,
  target_draft_id uuid,
  draft_subject text,
  draft_body text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  clean_subject text := trim(draft_subject);
  clean_body text := trim(draft_body);
  saved_id uuid;
  current_case_status text;
  current_invoice_status text;
  current_outstanding numeric;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  if not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = current_user_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to manage message drafts';
  end if;

  if clean_subject is null
     or char_length(clean_subject) not between 1 and 300
     or clean_body is null
     or char_length(clean_body) not between 1 and 20000 then
    raise exception 'Invalid message subject or body';
  end if;

  select cc.status, i.status, i.outstanding_amount
  into current_case_status, current_invoice_status, current_outstanding
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  where cc.id = target_case_id
    and cc.organization_id = target_organization_id
  for update of cc, i;

  if not found then
    raise exception 'Collection case not found';
  end if;

  if current_case_status in ('disputed', 'resolved', 'payment_promised')
     or current_invoice_status <> 'open'
     or current_outstanding <= 0 then
    raise exception 'Case is not eligible for routine communication';
  end if;

  if target_draft_id is null then
    insert into public.collection_message_drafts (
      organization_id, case_id, subject, body, created_by
    )
    values (
      target_organization_id, target_case_id,
      clean_subject, clean_body, current_user_id
    )
    returning id into saved_id;
  else
    update public.collection_message_drafts
    set subject = clean_subject,
        body = clean_body,
        status = 'draft',
        approved_by = null,
        approved_at = null,
        updated_at = now()
    where id = target_draft_id
      and organization_id = target_organization_id
      and case_id = target_case_id
    returning id into saved_id;

    if saved_id is null then
      raise exception 'Message draft not found';
    end if;
  end if;

  return saved_id;
end;
$$;

create or replace function public.approve_collection_message_draft(
  target_organization_id uuid,
  target_case_id uuid,
  target_draft_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  current_case_status text;
  current_invoice_status text;
  current_outstanding numeric;
  approved_id uuid;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  if not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = current_user_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to approve message drafts';
  end if;

  select cc.status, i.status, i.outstanding_amount
  into current_case_status, current_invoice_status, current_outstanding
  from public.collection_cases cc
  join public.invoices i
    on i.id = cc.invoice_id
    and i.organization_id = cc.organization_id
  where cc.id = target_case_id
    and cc.organization_id = target_organization_id
  for update of cc, i;

  if not found then
    raise exception 'Collection case not found';
  end if;

  if current_case_status in ('disputed', 'resolved', 'payment_promised')
     or current_invoice_status <> 'open'
     or current_outstanding <= 0 then
    raise exception 'Case is not eligible for routine communication';
  end if;

  update public.collection_message_drafts
  set status = 'approved',
      approved_by = current_user_id,
      approved_at = now(),
      updated_at = now()
  where id = target_draft_id
    and organization_id = target_organization_id
    and case_id = target_case_id
    and status = 'draft'
  returning id into approved_id;

  if approved_id is null then
    raise exception 'Draft not found or already approved';
  end if;

  return approved_id;
end;
$$;

revoke all on function public.save_collection_message_draft(
  uuid, uuid, uuid, text, text
) from public, anon, authenticated;

revoke all on function public.approve_collection_message_draft(
  uuid, uuid, uuid
) from public, anon, authenticated;

grant execute on function public.save_collection_message_draft(
  uuid, uuid, uuid, text, text
) to authenticated;

grant execute on function public.approve_collection_message_draft(
  uuid, uuid, uuid
) to authenticated;
