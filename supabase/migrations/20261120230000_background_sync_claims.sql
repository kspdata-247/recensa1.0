-- Fair, concurrency-safe background synchronization selection.
-- Attempts are tracked separately from successful synchronization timestamps.
create table public.background_sync_attempts (
  connection_id uuid not null,
  kind text not null check (kind in ('accounting','replies')),
  last_attempt_at timestamptz not null default now(),
  primary key (connection_id, kind)
);
alter table public.background_sync_attempts enable row level security;
revoke all on public.background_sync_attempts from public, anon, authenticated;

create or replace function public.claim_background_sync(target_kind text)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare selected_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Not authorized';
  end if;
  if target_kind not in ('accounting','replies') then
    raise exception 'Invalid synchronization kind';
  end if;

  -- Serialize claims across worker invocations.
  perform pg_advisory_xact_lock(hashtext('recensa-background-sync-' || target_kind));

  if target_kind = 'accounting' then
    select c.id into selected_id
    from public.accounting_connections c
    left join public.background_sync_attempts a
      on a.connection_id = c.id and a.kind = target_kind
    where c.provider = 'quickbooks' and c.status = 'connected'
      and (a.last_attempt_at is null or a.last_attempt_at < now() - interval '5 minutes')
    order by a.last_attempt_at asc nulls first, c.id
    limit 1;
  else
    select c.id into selected_id
    from public.company_email_connections c
    left join public.background_sync_attempts a
      on a.connection_id = c.id and a.kind = target_kind
    where c.provider = 'google' and c.status = 'connected'
      and c.gmail_read_enabled = true
      and (a.last_attempt_at is null or a.last_attempt_at < now() - interval '5 minutes')
    order by a.last_attempt_at asc nulls first, c.id
    limit 1;
  end if;

  if selected_id is not null then
    insert into public.background_sync_attempts(connection_id,kind,last_attempt_at)
    values (selected_id,target_kind,now())
    on conflict (connection_id,kind) do update set last_attempt_at = excluded.last_attempt_at;
  end if;
  return selected_id;
end;
$$;
revoke all on function public.claim_background_sync(text) from public, anon, authenticated;
grant execute on function public.claim_background_sync(text) to service_role;
