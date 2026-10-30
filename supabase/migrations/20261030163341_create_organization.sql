-- Recensa: Secure organization onboarding

create or replace function public.create_organization(
  organization_name text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_organization_id uuid;
  current_user_id uuid;
  cleaned_name text;
begin
  current_user_id := auth.uid();
  cleaned_name := btrim(organization_name);

  if current_user_id is null then
    raise exception 'Authentication required';
  end if;

  if cleaned_name is null
     or char_length(cleaned_name) < 2
     or char_length(cleaned_name) > 150 then
    raise exception 'Organization name must contain 2 to 150 characters';
  end if;

  insert into public.organizations (name)
  values (cleaned_name)
  returning id into new_organization_id;

  insert into public.organization_members (
    organization_id,
    user_id,
    role
  )
  values (
    new_organization_id,
    current_user_id,
    'owner'
  );

  return new_organization_id;
end;
$$;

-- Restrict execution to authenticated users.
revoke all on function public.create_organization(text) from public;
revoke all on function public.create_organization(text) from anon;

grant execute on function public.create_organization(text)
  to authenticated;

