-- Recensa: controlled collection activity recording.

create or replace function public.record_collection_activity(
  target_organization_id uuid,
  target_case_id uuid,
  target_activity_type text,
  activity_content text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  new_activity_id uuid;
  clean_content text := trim(activity_content);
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
    raise exception 'Not authorized to record collection activities';
  end if;

  if not exists (
    select 1
    from public.collection_cases c
    where c.id = target_case_id
      and c.organization_id = target_organization_id
  ) then
    raise exception 'Collection case not found';
  end if;

  if target_activity_type not in (
    'internal_note',
    'manual_contact'
  ) or target_activity_type is null then
    raise exception 'Unsupported activity type';
  end if;

  if clean_content is null
     or char_length(clean_content) < 1
     or char_length(clean_content) > 10000 then
    raise exception 'Activity content must contain 1 to 10000 characters';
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
    target_case_id,
    target_activity_type,
    clean_content,
    current_user_id
  )
  returning id into new_activity_id;

  if target_activity_type = 'manual_contact' then
    update public.collection_cases
    set last_contact_at = now(),
        updated_at = now()
    where id = target_case_id
      and organization_id = target_organization_id;
  end if;

  return new_activity_id;
end;
$$;

revoke all on function public.record_collection_activity(
  uuid, uuid, text, text
) from public, anon;

grant execute on function public.record_collection_activity(
  uuid, uuid, text, text
) to authenticated;
