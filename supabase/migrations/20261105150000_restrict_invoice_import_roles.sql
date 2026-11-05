-- Restrict invoice imports to organization owners and admins.
-- Preserve the existing import implementation and validation.

do $$
declare
  function_definition text;
  old_check text := $old$
  if auth.uid() is null or
     not public.is_organization_member(target_organization_id) then
    raise exception 'Not authorized for this organization';
  end if;
$old$;
  new_check text := $new$
  if auth.uid() is null or not exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_organization_id
      and m.user_id = auth.uid()
      and m.role in ('owner', 'admin')
  ) then
    raise exception 'Only owners and admins can import invoices';
  end if;
$new$;
begin
  select pg_get_functiondef(
    'public.import_invoices(uuid, jsonb)'::regprocedure
  )
  into function_definition;

  if function_definition is null then
    raise exception 'Invoice import function not found';
  end if;

  if strpos(function_definition, old_check) = 0 then
    raise exception 'Expected authorization check not found; migration stopped';
  end if;

  function_definition := replace(
    function_definition,
    old_check,
    new_check
  );

  execute function_definition;
end;
$$;
