-- ============================================================
-- Migration 038: data safety fixes (Founders OS 1.10.0)
-- ============================================================
-- Safe to run more than once. Changes no existing rows other than
-- the schema version marker.
--
--   1. Names and slugs are unique among live rows only, so a name in
--      the trash can be reused.
--   2. Transfers and restores update records and balances together.
--   3. The nightly purge skips accounts and categories still in use
--      instead of failing.
--   4. The summary views follow row level security, and a customer's
--      open task count leaves out archived and personal tasks.
-- ============================================================

begin;

-- ── 1. Unique names among live rows ─────────────────────────
-- Drops any full unique rule on exactly these columns, whatever its name.

do $$
declare
  r record;
begin
  for r in
    select i.indexrelid::regclass as index_name, i.indrelid::regclass as table_name, c.conname
    from pg_index i
    join (values
      ('tag_registry', 'slug'), ('playbooks', 'slug'), ('projects', 'slug'),
      ('financial_categories', 'name'), ('financial_accounts', 'name')
    ) as target (tbl, col) on i.indrelid = ('public.' || target.tbl)::regclass
    left join pg_constraint c on c.conindid = i.indexrelid and c.contype = 'u'
    where i.indisunique and not i.indisprimary and i.indpred is null and i.indexprs is null
      and (select array_agg(a.attname::text order by a.attname::text)
           from pg_attribute a
           where a.attrelid = i.indrelid and a.attnum = any (i.indkey::int2[]))
          = array['company_id', target.col]
  loop
    if r.conname is not null then
      execute format('alter table %s drop constraint %I', r.table_name, r.conname);
    else
      execute format('drop index %s', r.index_name);
    end if;
  end loop;
end;
$$;

create unique index if not exists idx_tag_registry_slug
  on tag_registry (company_id, slug) where deleted_at is null;
create unique index if not exists idx_playbooks_company_slug
  on playbooks (company_id, slug) where deleted_at is null;
create unique index if not exists idx_projects_company_slug
  on projects (company_id, slug) where deleted_at is null;
create unique index if not exists idx_financial_categories_company_name
  on financial_categories (company_id, name) where deleted_at is null;
create unique index if not exists idx_financial_accounts_company_name
  on financial_accounts (company_id, name) where deleted_at is null;

-- ── 2. Transfers and restores in one step ───────────────────

-- ── RPC: create_financial_transfer ─────────────────────────
-- Records both sides of a transfer and updates both balances, or neither.

create or replace function create_financial_transfer(
  p_company_id      text,
  p_date            date,
  p_out_description text,
  p_in_description  text,
  p_amount          numeric,
  p_category_id     uuid,
  p_from_account_id uuid,
  p_to_account_id   uuid
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_out financial_transactions;
  v_in  financial_transactions;
begin
  -- Lock both accounts in a fixed order, so two opposite transfers at the
  -- same moment wait for each other instead of failing.
  perform 1 from financial_accounts
    where id in (p_from_account_id, p_to_account_id)
    order by id for update;

  v_out := create_financial_transaction(
    p_company_id, p_date, p_out_description, -abs(p_amount), p_category_id,
    p_from_account_id, p_to_account_id, true);
  v_in := create_financial_transaction(
    p_company_id, p_date, p_in_description, abs(p_amount), p_category_id,
    p_to_account_id, p_from_account_id, true);
  return jsonb_build_object('outflow', to_jsonb(v_out), 'inflow', to_jsonb(v_in));
end;
$$;

-- ── RPC: restore_financial_transactions ────────────────────
-- Takes transactions out of the trash and re-applies their balances,
-- or changes nothing. Both sides of a transfer are passed together.

create or replace function restore_financial_transactions(
  p_company_id      text,
  p_transaction_ids uuid[]
)
returns setof financial_transactions
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
  v_tx financial_transactions;
begin
  -- Same lock order as create_financial_transfer.
  perform 1 from financial_accounts
    where id in (select account_id from financial_transactions where id = any (p_transaction_ids))
    order by id for update;

  foreach v_id in array p_transaction_ids loop
    update financial_transactions
      set deleted_at = null, archived = false
      where id = v_id
        and company_id = p_company_id
        and deleted_at is not null
    returning * into v_tx;

    if not found then
      raise exception 'Transaction % is not in the trash', v_id;
    end if;

    update financial_accounts
      set balance = balance + v_tx.amount
      where id = v_tx.account_id;

    return next v_tx;
  end loop;
end;
$$;

grant execute on function create_financial_transfer(
  text, date, text, text, numeric, uuid, uuid, uuid
) to service_role;
grant execute on function restore_financial_transactions(text, uuid[]) to service_role;

-- ── 3. Nightly purge ────────────────────────────────────────

create or replace function purge_soft_deleted_rows()
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  cutoff timestamptz := now() - interval '30 days';
  counts jsonb := '{}'::jsonb;
  n int;
begin
  delete from financial_transactions where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('financial_transactions', n); end if;

  -- Skip accounts and categories a remaining transaction still uses. Their
  -- foreign keys would fail the delete and roll back the whole purge.
  delete from financial_accounts a where a.deleted_at < cutoff
    and not exists (select 1 from financial_transactions t where t.account_id = a.id);
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('financial_accounts', n); end if;

  delete from financial_categories c where c.deleted_at < cutoff
    and not exists (select 1 from financial_transactions t where t.category_id = c.id);
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('financial_categories', n); end if;

  -- Interactions individually soft-deleted (before customers so the
  -- cascade from a customer purge doesn't double-count them).
  delete from interactions where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('interactions', n); end if;

  delete from customers where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('customers', n); end if;

  delete from contacts where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('contacts', n); end if;

  delete from tasks where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('tasks', n); end if;

  delete from tag_registry where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('tag_registry', n); end if;

  delete from playbooks where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('playbooks', n); end if;

  delete from playbook_steps where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('playbook_steps', n); end if;

  delete from projects where deleted_at < cutoff;
  get diagnostics n = row_count;
  if n > 0 then counts := counts || jsonb_build_object('projects', n); end if;

  return counts;
end;
$$;

-- ── 4. Views ────────────────────────────────────────────────

create or replace view customer_summary
with (security_invoker = true) as
select
  c.id,
  c.organization_name,
  c.customer_type,
  c.customer_phase,
  c.city,
  c.state,
  c.tags,
  c.company_id,
  c.created_at,
  c.updated_at,
  (
    select json_build_object(
      'name', ct.first_name || ' ' || ct.last_name,
      'email', ct.email,
      'role', ct.role
    )
    from contacts ct
    where ct.customer_id = c.id
      and ct.is_primary = true
      and ct.is_active = true
      and ct.deleted_at is null
    limit 1
  ) as primary_contact,
  (
    select max(i.interaction_date)
    from interactions i
    where i.customer_id = c.id
      and i.deleted_at is null
  ) as last_interaction_date,
  (
    select count(*)::int
    from tasks t
    join task_links tl on tl.task_id = t.id
    where tl.entity_type = 'customer'
      and tl.entity_id = c.id::text
      and t.status in ('todo', 'in_progress', 'blocked')
      and t.scope = 'org'
      and t.archived_at is null
      and t.deleted_at is null
  ) as open_tasks
from customers c
where c.deleted_at is null;

create or replace view financial_pl_summary
with (security_invoker = true) as
select
  t.company_id,
  date_trunc('month', t.date)  as month,
  c.name                        as category,
  c.type                        as category_type,
  sum(t.amount)                 as total
from financial_transactions t
join financial_categories c on c.id = t.category_id
where t.exclude_from_reports = false
  and t.archived = false
  and t.deleted_at is null
group by t.company_id, date_trunc('month', t.date), c.name, c.type;

create or replace view financial_pl_by_customer_summary
with (security_invoker = true) as
select
  t.company_id,
  date_trunc('month', t.date)  as month,
  t.customer_id,
  cust.organization_name        as customer_name,
  c.name                        as category,
  c.type                        as category_type,
  sum(t.amount)                 as total
from financial_transactions t
join financial_categories c on c.id = t.category_id
left join customers cust on cust.id = t.customer_id
where t.exclude_from_reports = false
  and t.archived = false
  and t.deleted_at is null
group by t.company_id, date_trunc('month', t.date), t.customer_id,
         cust.organization_name, c.name, c.type;

grant select on public.customer_summary                 to service_role, authenticated;
grant select on public.financial_pl_summary             to service_role, authenticated;
grant select on public.financial_pl_by_customer_summary to service_role, authenticated;

-- ── Schema version ──────────────────────────────────────────

update founders_os_meta
  set value = '38', updated_at = now()
  where key = 'schema_version';

commit;

notify pgrst, 'reload schema';
