alter table app_workspace add column if not exists fac_code text;

create table if not exists app_workspace_fac_sequence (
  root_workspace_id uuid not null references app_workspace(id) on delete cascade,
  prefix text not null,
  last_number bigint not null,
  primary key (root_workspace_id, prefix)
);

create table if not exists app_workspace_fac_tier (
  root_workspace_id uuid not null references app_workspace(id) on delete cascade,
  level_key text not null,
  fac_code text not null,
  primary key (root_workspace_id, level_key),
  unique (root_workspace_id, fac_code)
);

-- Keep the original value when a tier is renamed or reordered.
create or replace function app_fac_tier_code(org_id uuid, tier_key text, tier_name text) returns text
language plpgsql as $$
declare
  org_name text;
  org_code text;
  tier_code text;
  code_base text;
  candidate text;
  assigned text;
  suffix int := 1;
begin
  select fac_code into assigned from app_workspace_fac_tier
    where root_workspace_id = org_id and level_key = tier_key;
  if assigned is not null then
    return assigned;
  end if;

  -- Serialize the first assignment only. Existing tier reads don't lock the parent workspace.
  select name into org_name from app_workspace where id = org_id for no key update;
  if org_name is null then return null; end if;
  select fac_code into assigned from app_workspace_fac_tier
    where root_workspace_id = org_id and level_key = tier_key;
  if assigned is not null then
    return assigned;
  end if;

  org_code := coalesce(nullif(left(substring(upper(org_name) from '[A-Z0-9]+'), 4), ''), 'ORG');
  tier_code := case lower(tier_key) when 'headquarters' then 'HQ' else case lower(tier_name)
    when 'branch' then 'BR'
    when 'area' then 'AR'
    when 'district' then 'DT'
    when 'assembly' then 'AS'
    when 'field' then 'FL'
    when 'province' then 'PV'
    when 'region' then 'RG'
    when 'zone' then 'ZN'
    when 'parish' then 'PR'
    else coalesce(nullif(left(substring(upper(tier_name) from '[A-Z0-9]+'), 3), ''), 'UNIT')
  end end;
  code_base := 'FAC-' || org_code || '-' || tier_code;
  candidate := code_base;
  while exists (select 1 from app_workspace_fac_tier where root_workspace_id = org_id and fac_code = candidate) loop
    suffix := suffix + 1;
    candidate := code_base || suffix::text;
  end loop;
  insert into app_workspace_fac_tier(root_workspace_id, level_key, fac_code) values (org_id, tier_key, candidate);
  return candidate;
end;
$$;

create or replace function app_assign_workspace_fac_code() returns trigger
language plpgsql as $$
declare
  org_id uuid;
  level_key text;
  code_prefix text;
  next_number text;
begin
  if new.parent_id is null or new.fac_code is not null then
    return new;
  end if;

  with recursive ancestors as (
    select id, parent_id from app_workspace where id = new.parent_id
    union
    select w.id, w.parent_id from app_workspace w join ancestors a on w.id = a.parent_id
  )
  select id into org_id from ancestors where parent_id is null;
  if org_id is null then
    return new;
  end if;

  level_key := new.organisation_level_id;
  if level_key is null then
    select level->>'id' into level_key
      from app_workspace_organisation o cross join lateral jsonb_array_elements(o.levels) level
      where o.root_workspace_id = org_id and lower(level->>'name') = lower(new.tier)
      limit 1;
    level_key := coalesce(level_key, case when lower(new.tier) = 'branch' then 'branch' else 'legacy:' || lower(new.tier) end);
  end if;
  code_prefix := app_fac_tier_code(org_id, level_key, new.tier);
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
