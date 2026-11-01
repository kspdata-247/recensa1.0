-- Only owner/admin can delete an unapproved internal draft for their organization and case.
-- Approved drafts are retained for accountability.
create function public.delete_collection_message_draft(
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
  deleted_id uuid;
begin
  if current_user_id is null then
    raise exception 'Authentication required';
  end if;
  if not exists (
    select 1 from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = current_user_id
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to delete message drafts';
  end if;
  if not exists (
    select 1 from public.collection_cases cc
    where cc.id = target_case_id
      and cc.organization_id = target_organization_id
  ) then
    raise exception 'Collection case not found';
  end if;
  delete from public.collection_message_drafts d
  where d.id = target_draft_id
    and d.case_id = target_case_id
    and d.organization_id = target_organization_id
    and d.status = 'draft'
  returning d.id into deleted_id;
  if deleted_id is null then
    raise exception 'Draft not found or already approved';
  end if;
  return deleted_id;
end;
$$;

revoke all on function public.delete_collection_message_draft(uuid, uuid, uuid)
from public, anon, authenticated;
grant execute on function public.delete_collection_message_draft(uuid, uuid, uuid)
to authenticated;
