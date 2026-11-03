-- Preserve proposed row changes on UPDATE.
-- Continue protecting drafts with delivery records.

create or replace function public.protect_delivered_message_draft()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.collection_message_deliveries d
    where d.draft_id = old.id
  ) then
    raise exception 'Message has a delivery record and cannot be modified';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  return new;
end;
$$;
