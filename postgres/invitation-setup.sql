select pg_advisory_xact_lock(52617, 2);

alter table app_workspace_invitation
  add column if not exists protected_code bytea,
  add column if not exists setup_level_id text,
  add column if not exists provisioned_workspace_id uuid references app_workspace(id) on delete set null;

do $$
declare
  legacy_constraint text;
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'app_workspace_invitation'::regclass and conname = 'app_invitation_access'
  ) then
    for legacy_constraint in
      select conname from pg_constraint
      where conrelid = 'app_workspace_invitation'::regclass and contype = 'c'
        and pg_get_constraintdef(oid) like '%email IS NOT NULL%'
        and pg_get_constraintdef(oid) like '%role%'
    loop
      execute format('alter table app_workspace_invitation drop constraint %I', legacy_constraint);
    end loop;
    alter table app_workspace_invitation add constraint app_invitation_access
      check (role in ('admin', 'viewer') and (setup_level_id is null or role = 'admin'));
  end if;
end $$;
