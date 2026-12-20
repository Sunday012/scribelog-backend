alter table app_workspace add column if not exists fac_code text;

create table if not exists app_workspace_fac_sequence (
  root_workspace_id uuid not null references app_workspace(id) on delete cascade,
  prefix text not null,
  last_number bigint not null,
  primary key (root_workspace_id, prefix)
);

create or replace function app_assign_workspace_fac_code() returns trigger
language plpgsql as $$
declare
  org_id uuid;
  org_name text;
  org_code text;
  tier_code text;
  code_prefix text;
  next_number text;
begin
  if new.parent_id is null or new.fac_code is not null then
    return new;
  end if;

  with recursive ancestors as (
    select id, name, parent_id from app_workspace where id = new.parent_id
    union
    select w.id, w.name, w.parent_id from app_workspace w join ancestors a on w.id = a.parent_id
  )
  select id, name into org_id, org_name from ancestors where parent_id is null;
  if org_id is null then
    return new;
  end if;

  org_code := coalesce(nullif(left(substring(upper(org_name) from '[A-Z0-9]+'), 4), ''), 'ORG');
  tier_code := case lower(new.tier)
    when 'branch' then 'BR'
    when 'area' then 'AR'
    when 'district' then 'DT'
    when 'assembly' then 'AS'
    when 'field' then 'FL'
    when 'province' then 'PV'
    when 'region' then 'RG'
    when 'zone' then 'ZN'
    when 'parish' then 'PR'
    else coalesce(nullif(left(substring(upper(new.tier) from '[A-Z0-9]+'), 3), ''), 'UNIT')
  end;
  code_prefix := 'FAC-' || org_code || '-' || tier_code;
  insert into app_workspace_fac_sequence(root_workspace_id, prefix, last_number)
  values (org_id, code_prefix, 1)
  on conflict (root_workspace_id, prefix) do update
    set last_number = app_workspace_fac_sequence.last_number + 1
  returning last_number::text into next_number;

  new.fac_code := code_prefix || '-' || lpad(next_number, greatest(2, length(next_number)), '0');
  return new;
end;
$$;

drop trigger if exists app_workspace_fac_code on app_workspace;
create trigger app_workspace_fac_code before insert or update of fac_code on app_workspace
for each row execute function app_assign_workspace_fac_code();

-- Assign codes once to older units as well; existing codes are never regenerated.
do $$
declare unit_id uuid;
begin
  for unit_id in select id from app_workspace where parent_id is not null and fac_code is null order by lower(name), id loop
    update app_workspace set fac_code = null where id = unit_id and fac_code is null;
  end loop;
end;
$$;
