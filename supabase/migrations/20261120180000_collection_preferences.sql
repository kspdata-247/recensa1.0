-- Company communication preferences.
-- Saving preferences does not authorize automatic email sending.

create table public.collection_preferences (
  organization_id uuid primary key
    references public.organizations(id) on delete cascade,

  tone text not null default 'professional'
    check (tone in ('friendly', 'professional', 'firm')),

  frequency text not null default 'recommended'
    check (frequency in ('gentle', 'recommended', 'persistent')),

  custom_instruction text not null default ''
    check (char_length(custom_instruction) <= 500),

  updated_at timestamptz not null default now()
);

alter table public.collection_preferences
  enable row level security;

create policy collection_preferences_select
on public.collection_preferences
for select to authenticated
using (public.is_organization_member(organization_id));

grant select on public.collection_preferences to authenticated;

create function public.save_collection_preferences(
  target_organization_id uuid,
  selected_tone text,
  selected_frequency text,
  selected_instruction text default ''
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required';
  end if;

  if not exists (
    select 1
    from public.organization_members
    where organization_id = target_organization_id
      and user_id = (select auth.uid())
      and role in ('owner', 'admin')
  ) then
    raise exception 'Not authorized to update preferences';
  end if;

  if selected_tone is null
     or selected_tone not in ('friendly', 'professional', 'firm')
     or selected_frequency is null
     or selected_frequency not in ('gentle', 'recommended', 'persistent')
     or selected_instruction is null
     or char_length(selected_instruction) > 500 then
    raise exception 'Invalid communication preferences';
  end if;

  insert into public.collection_preferences (
    organization_id, tone, frequency,
    custom_instruction, updated_at
  )
  values (
    target_organization_id,
    selected_tone,
    selected_frequency,
    selected_instruction,
    now()
  )
  on conflict (organization_id)
  do update set
    tone = excluded.tone,
    frequency = excluded.frequency,
    custom_instruction = excluded.custom_instruction,
    updated_at = now();
end;
$$;

revoke all on function public.save_collection_preferences(
  uuid, text, text, text
) from public, anon;

grant execute on function public.save_collection_preferences(
  uuid, text, text, text
) to authenticated;
