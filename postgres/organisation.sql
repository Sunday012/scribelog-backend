-- app_workspace remains the only source of truth for church units and parents.
alter table app_workspace add column if not exists organisation_level_id text;
create index if not exists app_workspace_parent_idx on app_workspace(parent_id);

create table if not exists app_workspace_organisation (
  root_workspace_id uuid primary key references app_workspace(id) on delete cascade,
  levels jsonb not null check (jsonb_typeof(levels) = 'array')
);
