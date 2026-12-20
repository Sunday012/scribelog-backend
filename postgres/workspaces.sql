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

-- Only controlled sandbox deployments enable provisioning from these simulated checkouts.
create table if not exists app_sandbox_activation (
  id uuid primary key default gen_random_uuid(),
  user_id text not null unique references "user"(id) on delete cascade,
  email text not null,
  church_name text not null,
  product text not null,
  amount numeric(11,2) not null check (amount > 0),
  checkout_id text unique,
  checkout_url text,
  workspace_id uuid unique references app_workspace(id) on delete restrict
);

-- New code-based onboarding is isolated from direct-provisioning sandbox orders.
create table if not exists app_sandbox_onboarding (
  id uuid primary key default gen_random_uuid(),
  user_id text not null unique references "user"(id) on delete cascade,
  email text not null,
  product text not null,
  amount numeric(11,2) not null check (amount > 0),
  checkout_id text unique,
  checkout_url text,
  code_expires_at timestamptz,
  responsibilities text[] not null default '{}',
  workspace_id uuid unique references app_workspace(id) on delete restrict
);

-- Profile metadata belongs to exactly one Prisma workspace.
create table if not exists app_workspace_profile (
  workspace_id uuid primary key references app_workspace(id) on delete cascade,
  contact_email text not null default '' check (length(contact_email) <= 254),
  phone text not null default '' check (length(phone) <= 40),
  address text not null default '' check (length(address) <= 300),
  website text not null default '' check (length(website) <= 300),
  logo_data_url text check (length(logo_data_url) <= 180000)
);
