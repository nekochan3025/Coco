-- CocoLumber POS: Supabase schema. Run once in Supabase > SQL Editor > New query > Run.
-- Design: the browser may only READ (by role) and call the functions below. Every stock change
-- happens inside a function, in one transaction, so stock can never go negative or drift from history.

create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  role text not null default 'pending' check (role in ('admin','cashier','pending'))
);
-- upgrade path for projects created before usernames existed (safe to re-run)
alter table profiles add column if not exists username text;
alter table profiles add column if not exists contact_email text;
create unique index if not exists profiles_username_key on profiles (lower(username));
alter table profiles drop constraint if exists profiles_role_check;
alter table profiles add constraint profiles_role_check check (role in ('admin','cashier','pending'));

create table if not exists products (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null,
  unit text not null,
  stock numeric not null default 0 check (stock >= 0),
  reorder numeric not null default 0 check (reorder >= 0),
  removed boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists movements (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  product_id uuid references products(id),
  product text not null,
  type text not null check (type in ('Received','Sold','Transferred','Used','Returned to supplier','Adjustment')),
  dir text check (dir in ('IN','OUT')),
  qty numeric not null,
  unit text not null,
  amount numeric not null default 0,
  note text,
  dimensions text,
  pieces numeric,
  user_email text
);
create index if not exists movements_created_idx on movements (created_at);

create table if not exists sales (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  total numeric not null,
  customer text not null default 'Walk-in',
  note text,
  items jsonb not null,
  user_email text
);

-- ---------- helpers ----------
create or replace function is_admin() returns boolean
language sql stable security definer set search_path = public as
$$ select exists (select 1 from profiles where id = auth.uid() and role = 'admin') $$;

create or replace function is_staff() returns boolean
language sql stable security definer set search_path = public as
$$ select exists (select 1 from profiles where id = auth.uid() and role in ('admin','cashier')) $$;

create or replace function me() returns text
language sql stable security definer set search_path = public as
$$ select coalesce((select email from profiles where id = auth.uid()), 'unknown') $$;

-- First account becomes admin; every later sign-up is 'pending' (no access) until an admin approves it in the app.
-- The app signs people up as <username>@cocopos.app and passes username + contact email as metadata.
create or replace function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, role, username, contact_email)
  values (new.id, new.email, case when (select count(*) from profiles) = 0 then 'admin' else 'pending' end,
          nullif(lower(trim(new.raw_user_meta_data->>'username')), ''),
          nullif(trim(new.raw_user_meta_data->>'contact_email'), ''));
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function handle_new_user();

-- ---------- row level security: read only, by role ----------
alter table profiles enable row level security;
alter table products enable row level security;
alter table movements enable row level security;
alter table sales enable row level security;

drop policy if exists profiles_read on profiles;
create policy profiles_read on profiles for select to authenticated using (id = auth.uid() or is_admin());
drop policy if exists products_read on products;
create policy products_read on products for select to authenticated using (is_staff() and (not removed or is_admin()));
drop policy if exists movements_read on movements;
create policy movements_read on movements for select to authenticated using (is_admin());
drop policy if exists sales_read on sales;
create policy sales_read on sales for select to authenticated using (is_admin());
-- No insert/update/delete policies on purpose: the browser cannot write tables directly.
-- Newer Supabase projects do not expose new tables to logged-in users automatically.
grant usage on schema public to authenticated;
grant select on profiles, products, movements, sales to authenticated;

-- ---------- functions the app calls ----------
-- ---------- CATEGORIES (v6): admins can add, rename and delete ----------
create table if not exists categories (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  protected boolean not null default false,   -- built-in: the app's lumber / native logic depends on these names
  created_at timestamptz not null default now()
);
create unique index if not exists categories_name_uq on categories (lower(name));
alter table categories enable row level security;
drop policy if exists categories_read on categories;
create policy categories_read on categories for select to authenticated using (is_staff());
grant select on categories to authenticated;
insert into categories (name, protected) values ('Coco lumber', true), ('Native products', true), ('Hardware supply', true)
  on conflict do nothing;
insert into categories (name)                       -- keep every category already used by a product
  select distinct category from products where not removed and category not in (select name from categories)
  on conflict do nothing;
update categories set protected = true where name in ('Coco lumber','Native products','Hardware supply');

create or replace function add_category(p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare nm text := regexp_replace(trim(coalesce(p_name,'')), '\s+', ' ', 'g');
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if nm = '' or length(nm) > 40 then raise exception 'Category name must be 1 to 40 characters.'; end if;
  if exists (select 1 from categories where lower(name) = lower(nm)) then
    raise exception 'A category with this name already exists.'; end if;
  insert into categories (name) values (nm);
exception when unique_violation then raise exception 'A category with this name already exists.';
end $$;

create or replace function rename_category(p_id uuid, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare c categories%rowtype; nm text := regexp_replace(trim(coalesce(p_name,'')), '\s+', ' ', 'g');
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  select * into c from categories where id = p_id for update;
  if not found then raise exception 'Category not found.'; end if;
  if c.protected then raise exception '"%" is a built-in category and cannot be renamed.', c.name; end if;
  if nm = '' or length(nm) > 40 then raise exception 'Category name must be 1 to 40 characters.'; end if;
  if exists (select 1 from categories where lower(name) = lower(nm) and id <> p_id) then
    raise exception 'A category with this name already exists.'; end if;
  if nm = c.name then return; end if;
  update categories set name = nm where id = p_id;
  update products set category = nm where category = c.name;   -- products follow the new name, in one step
exception when unique_violation then raise exception 'A category with this name already exists.';
end $$;

create or replace function delete_category(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare c categories%rowtype; n int;
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  select * into c from categories where id = p_id for update;
  if not found then raise exception 'Category not found.'; end if;
  if c.protected then raise exception '"%" is a built-in category and cannot be deleted.', c.name; end if;
  select count(*) into n from products where category = c.name and not removed;
  if n > 0 then
    raise exception 'Cannot delete "%": % product(s) still use it. Move or remove them first.', c.name, n; end if;
  delete from categories where id = p_id;
end $$;

revoke all on function add_category(text), rename_category(uuid,text), delete_category(uuid) from public, anon;
grant execute on function add_category(text), rename_category(uuid,text), delete_category(uuid) to authenticated;

-- ---------- PARENT PRODUCTS AND SIZES (v9) ----------
-- A size (child) is a normal product row that points at its parent. Stock, sales and history work per size.
alter table products add column if not exists parent_id uuid references products(id);
create index if not exists products_parent_idx on products (parent_id);
-- "Plywood sheet · 4mm" for a size, plain name otherwise: what history and receipts show
create or replace function product_label(p products) returns text language sql stable as $$
  select case when p.parent_id is null then p.name
              else coalesce((select name from products where id = p.parent_id), '?') || ' · ' || p.name end $$;

-- ---------- NO DOUBLE BOOKING (v5) ----------
-- Every sale / stock movement carries a unique request id. If the same request arrives twice
-- (double tap, network retry), the second one is ignored instead of booking again.
create table if not exists request_log (id uuid primary key, created_at timestamptz not null default now());
alter table request_log enable row level security;  -- no policies: browsers cannot read or write it
drop function if exists record_sale(text,text,jsonb);
drop function if exists record_movement(uuid,text,numeric,text,text);

create or replace function record_sale(p_customer text, p_note text, p_items jsonb, p_request uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  it jsonb; p products%rowtype;
  qty numeric; price numeric; t numeric; w numeric; l numeric;
  used numeric; line_total numeric; total numeric := 0;
  sale_id uuid := gen_random_uuid(); items_out jsonb := '[]'::jsonb;
  dims text; base text; lumber boolean; who text := me(); ts timestamptz := now();
  cust text := nullif(trim(coalesce(p_customer,'')), ''); nte text := nullif(trim(coalesce(p_note,'')), '');
begin
  if not is_staff() then raise exception 'Your account is not approved yet.'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one sale item.'; end if;
  if p_request is not null then
    insert into request_log(id) values (p_request) on conflict do nothing;
    if not found then return null; end if;  -- already booked: do nothing
  end if;
  -- lock every product in this sale in a fixed order first, so two sales can never deadlock each other
  perform 1 from products where id in (select (e->>'product_id')::uuid from jsonb_array_elements(p_items) e) order by id for update;
  -- items are deducted one by one inside this transaction, so two lines of the same product are checked together
  for it in select jsonb_array_elements(p_items) loop
    select * into p from products where id = (it->>'product_id')::uuid and not removed for update;
    if not found then raise exception 'Product not found.'; end if;
    if exists (select 1 from products c where c.parent_id = p.id and not c.removed) then
      raise exception 'Choose a size for %.', p.name; end if;
    qty := (it->>'qty')::numeric; price := (it->>'price')::numeric;
    if qty is null or qty <= 0 or price is null or price < 0 then
      raise exception 'Enter quantity and actual selling price for each item.'; end if;
    lumber := p.category = 'Coco lumber'; dims := null;
    if lumber then
      t := (it->>'thick')::numeric; w := (it->>'width')::numeric; l := (it->>'length')::numeric;
      if coalesce(t,0) <= 0 or coalesce(w,0) <= 0 or coalesce(l,0) <= 0 then
        raise exception 'Enter lumber thickness, width, and length for every lumber line.'; end if;
      used := round((t * w * l / 12) * qty, 8);
      dims := trim_scale(t)::text || ' × ' || trim_scale(w)::text || ' × ' || trim_scale(l)::text;
      base := trim_scale(qty)::text || ' pcs · ' || dims;
    else
      used := qty; base := trim_scale(qty)::text || ' ' || p.unit;
    end if;
    if used > p.stock + 0.000000001 then
      raise exception 'Not enough stock for %. Required: % %; available: % %.',
        product_label(p), round(used,2), p.unit, round(p.stock,2), p.unit; end if;
    line_total := round(qty * price, 2); total := total + line_total;
    update products set stock = round(stock - used, 8) where id = p.id;
    insert into movements (created_at, product_id, product, type, qty, unit, amount, note, dimensions, pieces, user_email)
    values (ts, p.id, product_label(p), 'Sold', used, case when lumber then 'board feet' else p.unit end, line_total,
            concat_ws(' · ', base, case when cust is not null then 'Customer: ' || cust end, nte), dims, qty, who);
    items_out := items_out || jsonb_build_object('product', product_label(p), 'qty', qty,
      'unit', case when lumber then 'pieces' else p.unit end, 'amount', line_total,
      'details', case when lumber then dims || ' lumber · ' || round(used,2) || ' BF' else base end);
  end loop;
  insert into sales (id, created_at, total, customer, note, items, user_email)
  values (sale_id, ts, total, coalesce(cust,'Walk-in'), nte, items_out, who);
  return sale_id;
end $$;

create or replace function record_movement(p_product uuid, p_type text, p_qty numeric, p_note text, p_dest text, p_request uuid default null)
returns void language plpgsql security definer set search_path = public as $$
declare p products%rowtype; is_in boolean := (p_type = 'Received'); nte text := nullif(trim(coalesce(p_note,'')), '');
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if p_type not in ('Received','Transferred','Used','Returned to supplier') then raise exception 'Invalid movement type.'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Enter a quantity greater than zero.'; end if;
  if not is_in and nte is null then raise exception 'Please add a required note for stock out.'; end if;
  if p_type = 'Transferred' and nullif(trim(coalesce(p_dest,'')), '') is null then
    raise exception 'Please enter the transfer destination.'; end if;
  if p_request is not null then
    insert into request_log(id) values (p_request) on conflict do nothing;
    if not found then return; end if;  -- already booked: do nothing
  end if;
  select * into p from products where id = p_product and not removed for update;
  if not found then raise exception 'Product not found.'; end if;
  if exists (select 1 from products c where c.parent_id = p.id and not c.removed) then
    raise exception 'Choose a size for %.', p.name; end if;
  if not is_in and p_qty > p.stock + 0.000000001 then
    raise exception 'Insufficient stock. Available: % %.', round(p.stock,2), p.unit; end if;
  update products set stock = round(stock + case when is_in then p_qty else -p_qty end, 8) where id = p.id;
  insert into movements (product_id, product, type, qty, unit, note, user_email)
  values (p.id, product_label(p), p_type, p_qty, p.unit,
          case when is_in then coalesce(nte,'Stock received')
               when p_type = 'Transferred' then 'To ' || trim(p_dest) || ' · ' || nte else nte end, me());
end $$;

drop function if exists save_product(uuid,text,text,text,numeric,numeric);
create or replace function save_product(p_id uuid, p_name text, p_category text, p_unit text, p_stock numeric, p_reorder numeric, p_parent uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare p products%rowtype; par products%rowtype; nm text := trim(coalesce(p_name,'')); un text := trim(coalesce(p_unit,''));
  diff numeric; pid uuid; cat text := regexp_replace(trim(coalesce(p_category,'')), '\s+', ' ', 'g'); cname text;
  par_id uuid; has_kids boolean := false; lbl text;
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if nm = '' then raise exception 'Product name is required.'; end if;
  if coalesce(p_stock,0) < 0 or coalesce(p_reorder,0) < 0 then raise exception 'Stock and alert threshold cannot be negative.'; end if;

  -- an existing product keeps its parent (or lack of one); only a new product can be given a parent
  if p_id is not null then
    select * into p from products where id = p_id and not removed for update;
    if not found then raise exception 'Product not found.'; end if;
    par_id := p.parent_id;
    has_kids := exists (select 1 from products where parent_id = p.id and not removed);
  else
    par_id := p_parent;
  end if;

  if par_id is not null then
    -- a size copies its category and unit from the parent
    select * into par from products where id = par_id and not removed for update;
    if not found then raise exception 'Parent product not found.'; end if;
    if par.parent_id is not null then raise exception 'A size cannot have sizes of its own.'; end if;
    if par.category = 'Coco lumber' then
      raise exception 'Coco lumber is measured by dimensions and cannot have sizes.'; end if;
    if p_id is null and par.stock <> 0 and not exists (select 1 from products where parent_id = par.id and not removed) then
      raise exception '% still has % % in stock. Edit it and set its stock to 0 first, then enter that stock as the opening stock of a size.',
        par.name, round(par.stock,2), par.unit; end if;
    cname := par.category; un := par.unit;
    if exists (select 1 from products where parent_id = par_id and not removed and lower(name) = lower(nm) and id is distinct from p_id) then
      raise exception 'This product already has a size with this name.'; end if;
  else
    if un = '' then raise exception 'Product unit is required.'; end if;
    if cat = '' or length(cat) > 40 then raise exception 'Category name must be 1 to 40 characters.'; end if;
    -- use the existing category (any capitalisation), or create it when it is new; if the save fails, the new category is not kept either
    insert into categories (name) values (cat) on conflict do nothing;
    select name into cname from categories where lower(name) = lower(cat) for share;   -- cannot be deleted while we save
    if not found then raise exception 'Choose a valid category.'; end if;
    if cname = 'Coco lumber' then
      if has_kids then raise exception 'Coco lumber cannot have sizes.'; end if;
      if lower(un) <> 'board feet' then raise exception 'Coco lumber must use board feet.'; end if; un := 'board feet'; end if;
    if exists (select 1 from products where parent_id is null and not removed and lower(name) = lower(nm) and id is distinct from p_id) then
      raise exception 'A product with this name already exists.'; end if;
  end if;

  if p_id is not null then
    -- a product that has sizes holds no stock itself: its sizes do
    diff := case when has_kids then 0 else round(coalesce(p_stock,0) - p.stock, 8) end;
    update products set name = nm, category = cname, unit = un, reorder = coalesce(p_reorder,0) where id = p_id;
    if has_kids then update products set category = cname, unit = un where parent_id = p_id; end if;
    select * into p from products where id = p_id; lbl := product_label(p);
    if diff <> 0 then
      update products set stock = round(stock + diff, 8) where id = p_id;
      insert into movements (product_id, product, type, dir, qty, unit, note, user_email)
      values (p_id, lbl, 'Adjustment', case when diff > 0 then 'IN' else 'OUT' end, abs(diff), un, 'Stock corrected in Edit product', me());
    end if;
    return p_id;
  end if;

  insert into products (name, category, unit, stock, reorder, parent_id) values (nm, cname, un, 0, coalesce(p_reorder,0), par_id) returning id into pid;
  if coalesce(p_stock,0) > 0 then
    update products set stock = p_stock where id = pid;
    select * into p from products where id = pid; lbl := product_label(p);
    insert into movements (product_id, product, type, dir, qty, unit, note, user_email)
    values (pid, lbl, 'Adjustment', 'IN', p_stock, un, 'Opening stock', me());
  end if;
  return pid;
end $$;

create or replace function remove_product(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p products%rowtype; k products%rowtype;
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  select * into p from products where id = p_id and not removed for update;
  if not found then raise exception 'Product not found.'; end if;
  -- deleting a parent deletes all its sizes too (each one's leftover stock is written off in the history)
  for k in select * from products where parent_id = p.id and not removed for update loop
    if k.stock > 0 then
      insert into movements (product_id, product, type, dir, qty, unit, note, user_email)
      values (k.id, product_label(k), 'Adjustment', 'OUT', k.stock, k.unit, 'Product removed from inventory', me());
    end if;
    update products set stock = 0, removed = true where id = k.id;
  end loop;
  if p.stock > 0 then
    insert into movements (product_id, product, type, dir, qty, unit, note, user_email)
    values (p.id, product_label(p), 'Adjustment', 'OUT', p.stock, p.unit, 'Product removed from inventory', me());
  end if;
  update products set stock = 0, removed = true where id = p.id;
end $$;

create or replace function change_unit(p_id uuid, p_unit text) returns void
language plpgsql security definer set search_path = public as $$
declare p products%rowtype; un text := trim(coalesce(p_unit,''));
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if un = '' then raise exception 'Enter a unit name.'; end if;
  select * into p from products where id = p_id and not removed for update;
  if not found then raise exception 'Product not found.'; end if;
  if p.parent_id is not null then raise exception 'A size uses its parent''s unit. Change the unit on the parent product.'; end if;
  if p.category = 'Coco lumber' and lower(un) <> 'board feet' then
    raise exception 'Coco lumber stock must remain measured in board feet for automatic dimension calculations.'; end if;
  un := case when p.category = 'Coco lumber' then 'board feet' else un end;
  update products set unit = un where id = p_id or parent_id = p_id;   -- sizes follow their parent
end $$;

create or replace function set_user_role(p_id uuid, p_role text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if p_role not in ('pending','cashier','admin') then raise exception 'Invalid role.'; end if;
  if p_id = auth.uid() then raise exception 'You cannot change your own role.'; end if;
  update profiles set role = p_role where id = p_id;
  if not found then raise exception 'User not found.'; end if;
end $$;

create or replace function reset_data() returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  delete from movements where true; delete from sales where true; delete from products where true;
end $$;

-- Only signed-in users may call the functions (functions are public by default in Postgres).
revoke all on function record_sale(text,text,jsonb,uuid), record_movement(uuid,text,numeric,text,text,uuid),
  save_product(uuid,text,text,text,numeric,numeric,uuid), remove_product(uuid), change_unit(uuid,text), reset_data(), set_user_role(uuid,text) from public, anon;
grant execute on function record_sale(text,text,jsonb,uuid), record_movement(uuid,text,numeric,text,text,uuid),
  save_product(uuid,text,text,text,numeric,numeric,uuid), remove_product(uuid), change_unit(uuid,text), reset_data(), set_user_role(uuid,text) to authenticated;

-- (Sample products were removed from this script: re-running it must never bring back data that was cleared.)

-- ---------- LIVE SYNC (v4): push changes to every open screen instantly ----------
do $$ begin
  begin alter publication supabase_realtime add table products; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table movements; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table sales; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table categories; exception when duplicate_object then null; end;
end $$;

-- ---------- ANDROID APP (v10): the device keeps the records, an Admin presses "Approve & upload" ----------
create table if not exists sync_state (
  id boolean primary key default true check (id),   -- always exactly one row
  version bigint not null default 0,
  last_batch uuid,
  updated_at timestamptz not null default now()
);
insert into sync_state (id) values (true) on conflict do nothing;
alter table sync_state enable row level security;
drop policy if exists sync_state_read on sync_state;
create policy sync_state_read on sync_state for select to authenticated using (is_staff());
grant select on sync_state to authenticated;

-- Any change made outside the app (the old website, the SQL editor) also moves the version on,
-- so the app refuses to upload on top of it instead of silently overwriting it.
create or replace function bump_sync() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('cocopos.uploading', true), '') <> 'on' then
    update sync_state set version = version + 1, last_batch = null, updated_at = now() where id;
  end if;
  return null;
end $$;
do $$ declare t text; begin
  foreach t in array array['products','categories','movements','sales'] loop
    execute format('drop trigger if exists %I on %I', t || '_bump_add', t);
    execute format('create trigger %I after insert or delete on %I for each row execute function bump_sync()', t || '_bump_add', t);
    execute format('drop trigger if exists %I on %I', t || '_bump_edit', t);
    execute format('create trigger %I after update on %I for each row when (old.* is distinct from new.*) execute function bump_sync()', t || '_bump_edit', t);
  end loop;
end $$;

-- Everything waiting on the device arrives in ONE transaction: all of it is saved, or none of it.
-- Sending the same records again changes nothing (history rows are matched by id).
create or replace function upload_batch(p_batch uuid, p_base bigint, p_unacked uuid[], p_products jsonb, p_categories jsonb,
  p_movements jsonb, p_sales jsonb, p_void uuid[]) returns bigint
language plpgsql security definer set search_path = public as $$
declare s sync_state%rowtype;
begin
  if not is_admin() then raise exception 'Admins only.'; end if;
  if coalesce(jsonb_array_length(p_categories), 0) = 0 then raise exception 'The upload is incomplete. Nothing was uploaded.'; end if;
  select * into s from sync_state where id for update;
  -- accept if nothing changed since this device last synced, or the last change was this device's own unanswered upload
  if s.version is distinct from p_base and not coalesce(s.last_batch = any(p_unacked), false) then
    raise exception 'The cloud has changes that this device does not have (from another device, the website, or an old backup). Nothing was uploaded.';
  end if;
  perform set_config('cocopos.uploading', 'on', true);

  delete from categories where not protected and id not in (select (e->>'id')::uuid from jsonb_array_elements(p_categories) e);
  update categories set name = '~' || id::text where not protected;   -- temporary, so swapped names never collide
  insert into categories (id, name, protected)
    select x.id, x.name, x.protected from jsonb_to_recordset(p_categories) as x(id uuid, name text, protected boolean)
    on conflict (id) do update set name = excluded.name;

  insert into products (id, name, category, unit, stock, reorder, removed, parent_id, created_at)
    select x.id, x.name, x.category, x.unit, x.stock, x.reorder, x.removed, x.parent_id, x.created_at
    from jsonb_to_recordset(p_products) as x(id uuid, name text, category text, unit text, stock numeric, reorder numeric,
      removed boolean, parent_id uuid, created_at timestamptz)
    on conflict (id) do update set name = excluded.name, category = excluded.category, unit = excluded.unit,
      stock = excluded.stock, reorder = excluded.reorder, removed = excluded.removed, parent_id = excluded.parent_id;

  -- entries the Admin cancelled on the device (only matters if an earlier, unanswered upload had already sent them)
  delete from movements where id = any(coalesce(p_void, '{}'));
  delete from sales where id = any(coalesce(p_void, '{}'));

  insert into movements (id, created_at, product_id, product, type, dir, qty, unit, amount, note, dimensions, pieces, user_email)
    select x.id, x.created_at, x.product_id, x.product, x.type, x.dir, x.qty, x.unit, x.amount, x.note, x.dimensions, x.pieces, x.user_email
    from jsonb_to_recordset(p_movements) as x(id uuid, created_at timestamptz, product_id uuid, product text, type text, dir text,
      qty numeric, unit text, amount numeric, note text, dimensions text, pieces numeric, user_email text)
    on conflict (id) do nothing;

  insert into sales (id, created_at, total, customer, note, items, user_email)
    select x.id, x.created_at, x.total, x.customer, x.note, x.items, x.user_email
    from jsonb_to_recordset(p_sales) as x(id uuid, created_at timestamptz, total numeric, customer text, note text, items jsonb, user_email text)
    on conflict (id) do nothing;

  update sync_state set version = version + 1, last_batch = p_batch, updated_at = now() where id returning version into s.version;
  return s.version;
end $$;
revoke all on function upload_batch(uuid,bigint,uuid[],jsonb,jsonb,jsonb,jsonb,uuid[]) from public, anon;
grant execute on function upload_batch(uuid,bigint,uuid[],jsonb,jsonb,jsonb,jsonb,uuid[]) to authenticated;
