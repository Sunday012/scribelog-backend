create table public.activation_codes (
  code_hash text primary key check (length(code_hash) = 64),
  purchaser_email text not null,
  expires_at timestamptz not null,
  redeemed_by uuid references auth.users(id),
  workspace_code text references public.workspaces(code),
  revoked_at timestamptz
);

alter table public.activation_codes enable row level security;
revoke all on public.activation_codes from public, anon, authenticated;

create function public.verify_activation_code(p_code text, p_email text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.activation_codes
    where code_hash = encode(sha256(convert_to(upper(btrim(p_code)), 'UTF8')), 'hex')
      and lower(purchaser_email) = lower(btrim(p_email))
      and expires_at > now() and revoked_at is null and redeemed_by is null
  );
$$;

create function public.activate_church_workspace(p_user uuid, p_code text, p_name text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  activation public.activation_codes%rowtype;
  account_email text;
  new_code text;
begin
  select email into account_email from auth.users
  where id = p_user and email_confirmed_at is not null;
  if account_email is null or p_name is null or length(btrim(p_name)) not between 2 and 100 then
    raise exception 'A confirmed email and a church name are required.';
  end if;

  select * into activation from public.activation_codes
  where code_hash = encode(sha256(convert_to(upper(btrim(p_code)), 'UTF8')), 'hex')
    and lower(purchaser_email) = lower(account_email)
  for update;
  if found and activation.redeemed_by = p_user and activation.workspace_code is not null
      and exists (select 1 from public.workspace_members m
                  where m.workspace_code = activation.workspace_code and m.user_id = p_user) then
    return activation.workspace_code;
  end if;
  if not found or activation.expires_at <= now() or activation.revoked_at is not null or activation.redeemed_by is not null then
    raise exception 'This activation code is unavailable.';
  end if;

  new_code := 'church-' || gen_random_uuid()::text;
  insert into public.workspaces (code, name, level, fac_code)
  values (new_code, btrim(p_name), 'Headquarters', 'SL-' || gen_random_uuid()::text);
  insert into public.workspace_members (workspace_code, user_id, role)
  values (new_code, p_user, 'owner');
  update public.activation_codes set redeemed_by = p_user, workspace_code = new_code
  where code_hash = activation.code_hash;
  return new_code;
end;
$$;

revoke all on function public.verify_activation_code(text, text) from public, anon, authenticated;
grant execute on function public.verify_activation_code(text, text) to service_role;
revoke all on function public.activate_church_workspace(uuid, text, text) from public, anon, authenticated;
grant execute on function public.activate_church_workspace(uuid, text, text) to service_role;

create function public.issue_activation_code(p_email text, p_expires_at timestamptz)
returns text language plpgsql security definer set search_path = '' as $$
declare
  code text := 'SL-' || upper(replace(gen_random_uuid()::text, '-', ''));
begin
  if p_email is null or position('@' in p_email) < 2 or p_expires_at is null or p_expires_at <= now() then
    raise exception 'A purchase email and future expiry are required.';
  end if;
  insert into public.activation_codes (code_hash, purchaser_email, expires_at)
  values (encode(sha256(convert_to(code, 'UTF8')), 'hex'), lower(btrim(p_email)), p_expires_at);
  return code;
end;
$$;

revoke all on function public.issue_activation_code(text, timestamptz) from public, anon, authenticated;
grant execute on function public.issue_activation_code(text, timestamptz) to service_role;
