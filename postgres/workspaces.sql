create table if not exists app_workspace (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  tier text not null,
  parent_id uuid references app_workspace(id) on delete restrict
);

create table if not exists app_workspace_member (
  workspace_id uuid not null references app_workspace(id) on delete cascade,
  user_id text not null references "user"(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'viewer')),
  primary key (workspace_id, user_id)
);

create table if not exists app_workspace_invitation (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references app_workspace(id) on delete cascade,
  token_hash bytea not null unique,
  email text,
  role text not null check (role in ('admin', 'viewer') and (email is not null or role = 'viewer')),
  invited_by text references "user"(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days',
  accepted_by text references "user"(id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz
);

create index if not exists app_invitation_history
  on app_workspace_invitation (workspace_id, created_at desc, id desc);
