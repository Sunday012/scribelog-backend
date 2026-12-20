create table if not exists app_module_record (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app_workspace(id) on delete cascade,
  page text not null,
  workflow text not null,
  title text not null check (char_length(btrim(title)) between 1 and 140),
  status text not null check (status in ('Active', 'Draft', 'Pending', 'Approved', 'On leave', 'Closed')),
  record_date date not null,
  detail text not null default '' check (char_length(detail) <= 700),
  staff_person_id uuid references app_module_record(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index if not exists app_module_record_workspace_page on app_module_record (workspace_id, page, created_at desc, id desc);

create table if not exists app_module_activity (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app_workspace(id) on delete cascade,
  page text not null,
  action text not null,
  actor text not null,
  detail text not null,
  occurred_at timestamptz not null default now()
);
create index if not exists app_module_activity_workspace on app_module_activity (workspace_id, occurred_at desc, id desc);
