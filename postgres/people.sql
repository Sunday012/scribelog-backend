-- Membership register entries are not login accounts or workspace permissions.
create table if not exists app_people_record (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app_workspace(id) on delete cascade,
  workflow text not null check (workflow in ('members', 'communicants', 'baptism', 'tithers', 'permits', 'marriage', 'departments')),
  title text not null check (char_length(btrim(title)) between 1 and 140),
  status text not null check (status in ('Active', 'Draft', 'Pending', 'Approved', 'On leave', 'Closed')),
  record_date date not null,
  detail text not null default '' check (char_length(detail) <= 700),
  created_by text references "user"(id) on delete set null,
  created_at timestamptz not null default now(),
  approved_by text references "user"(id) on delete set null,
  approved_at timestamptz
);

create index if not exists app_people_record_workspace
  on app_people_record (workspace_id, created_at desc, id desc);
