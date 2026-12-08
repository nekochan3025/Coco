// CocoLumber POS business rules, run on the device. Pure functions: they never change the state they are given.
// Each action returns a "change set" that the store writes in ONE transaction, or throws and changes nothing.
// The rules mirror the database functions in supabase/schema.sql (same limits, same messages).
(() => {
const LUMBER = 'Coco lumber';
const STORES = ['products', 'categories', 'movements', 'sales', 'entries'];
const round8 = n => Math.round(n * 1e8) / 1e8;
const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const clean = s => String(s ?? '').trim();
const squash = s => clean(s).replace(/\s+/g, ' ');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const shown = n => String(round2(n));
const fail = m => { throw new Error(m); };

const emptyState = () => ({ products: [], categories: [], movements: [], sales: [], entries: [] });

function txn(state, ctx) {
  const changed = { products: new Map(), categories: new Map(), movements: new Map(), sales: new Map(), entries: new Map() };
  const removedCategories = new Set();
  const all = store => {
    const map = new Map(state[store].map(r => [r.id, r]));
    changed[store].forEach((r, id) => map.set(id, r));
    if (store === 'categories') removedCategories.forEach(id => map.delete(id));
    return [...map.values()];
  };
  const put = (store, rec) => { changed[store].set(rec.id, rec); return rec; };
  const edit = (store, rec, patch) => put(store, { ...rec, ...patch });
  const product = id => all('products').find(p => p.id === id);
  const kids = id => all('products').filter(p => p.parent_id === id && !p.removed);
  const label = p => p.parent_id ? `${product(p.parent_id)?.name ?? '?'} · ${p.name}` : p.name;
  const entry = { id: ctx.uuid(), at: ctx.now.toISOString(), user: ctx.user.name, userEmail: ctx.user.email, status: 'waiting' };
  const movement = fields => put('movements', {
    id: ctx.uuid(), date: ctx.now.toISOString(), dir: null, amount: 0, note: null, dimensions: null, pieces: null,
    user: ctx.user.email, up: false, cancelled: false, entryId: entry.id, ...fields,
  });
  const result = (kind, summary, extra) => {
    put('entries', { ...entry, kind, summary });
    return { ...toChanges(), ...extra };
  };
  const toChanges = () => ({
    put: Object.fromEntries(STORES.map(s => [s, [...changed[s].values()]])),
    del: { categories: [...removedCategories] },
  });
  return { all, put, edit, product, kids, label, entry, movement, result, toChanges, removedCategories };
}

const needAdmin = ctx => { if (ctx.user.role !== 'admin') fail('Admins only.'); };
const needStaff = ctx => { if (!['admin', 'cashier'].includes(ctx.user.role)) fail('Your account is not approved yet.'); };

function recordSale(state, { items, customer, note }, ctx) {
  needStaff(ctx);
  if (!Array.isArray(items) || !items.length) fail('Add at least one sale item.');
  const t = txn(state, ctx), saleId = ctx.uuid(), out = [];
  const cust = clean(customer) || null, nte = clean(note) || null;
  let total = 0;
  for (const it of items) {
    const p = t.product(it.product_id);
    if (!p || p.removed) fail('Product not found.');
    if (t.kids(p.id).length) fail(`Choose a size for ${p.name}.`);
    const qty = Number(it.qty), price = it.price === '' || it.price == null ? NaN : Number(it.price);
    if (!(qty > 0) || !(price >= 0) || !isFinite(qty) || !isFinite(price)) fail('Enter quantity and actual selling price for each item.');
    const lumber = p.category === LUMBER;
    let used = qty, dims = null, base = `${qty} ${p.unit}`;
    if (lumber) {
      const th = Number(it.thick), w = Number(it.width), l = Number(it.length);
      if (!(th > 0 && w > 0 && l > 0)) fail('Enter lumber thickness, width, and length for every lumber line.');
      used = round8((th * w * l / 12) * qty);
      dims = `${th} × ${w} × ${l}`;
      base = `${qty} pcs · ${dims}`;
    }
    const name = t.label(p);
    if (used > p.stock + 1e-9) fail(`Not enough stock for ${name}. Required: ${shown(used)} ${p.unit}; available: ${shown(p.stock)} ${p.unit}.`);
    const lineTotal = round2(qty * price);
    total = round2(total + lineTotal);
    t.edit('products', p, { stock: round8(p.stock - used) });
    t.movement({
      productId: p.id, product: name, type: 'Sold', qty: used, unit: lumber ? 'board feet' : p.unit, amount: lineTotal,
      note: [base, cust && `Customer: ${cust}`, nte].filter(Boolean).join(' · '), dimensions: dims, pieces: qty,
    });
    out.push({ product: name, qty, unit: lumber ? 'pieces' : p.unit, amount: lineTotal, details: lumber ? `${dims} lumber · ${shown(used)} BF` : base });
  }
  t.put('sales', { id: saleId, date: ctx.now.toISOString(), total, customer: cust || 'Walk-in', note: nte, items: out, user: ctx.user.email, up: false, cancelled: false, entryId: t.entry.id });
  return t.result('sale', `Sale ₱${total.toFixed(2)}: ${out.map(i => `${i.product} × ${i.qty}`).join(', ')}`, { total });
}

function recordMovement(state, { productId, type, qty, note, dest }, ctx) {
  needAdmin(ctx);
  const isIn = type === 'Received', q = Number(qty), nte = clean(note) || null;
  if (!['Received', 'Transferred', 'Used', 'Returned to supplier'].includes(type)) fail('Invalid movement type.');
  if (!(q > 0) || !isFinite(q)) fail('Enter a quantity greater than zero.');
  if (!isIn && !nte) fail('Please add a required note for stock out.');
  if (type === 'Transferred' && !clean(dest)) fail('Please enter the transfer destination.');
  const t = txn(state, ctx), p = t.product(productId);
  if (!p || p.removed) fail('Product not found.');
  if (t.kids(p.id).length) fail(`Choose a size for ${p.name}.`);
  if (!isIn && q > p.stock + 1e-9) fail(`Insufficient stock. Available: ${shown(p.stock)} ${p.unit}.`);
  const name = t.label(p);
  t.edit('products', p, { stock: round8(p.stock + (isIn ? q : -q)) });
  t.movement({ productId: p.id, product: name, type, qty: q, unit: p.unit,
    note: isIn ? (nte || 'Stock received') : type === 'Transferred' ? `To ${clean(dest)} · ${nte}` : nte });
  return t.result('movement', `${type} ${q} ${p.unit} · ${name}`);
}

function saveProduct(state, { id, name, category, unit, stock, reorder, parentId }, ctx) {
  needAdmin(ctx);
  const t = txn(state, ctx), nm = clean(name), st = Number(stock) || 0, ro = Number(reorder) || 0;
  let un = clean(unit);
  if (!nm) fail('Product name is required.');
  if (st < 0 || ro < 0 || !isFinite(st) || !isFinite(ro)) fail('Stock and alert threshold cannot be negative.');
  let p = null, parId = parentId || null, hasKids = false;
  if (id) {
    p = t.product(id);
    if (!p || p.removed) fail('Product not found.');
    parId = p.parent_id || null;
    hasKids = t.kids(p.id).length > 0;
  }
  const others = t.all('products').filter(x => !x.removed && x.id !== id);
  let cname;
  if (parId) {
    const par = t.product(parId);
    if (!par || par.removed) fail('Parent product not found.');
    if (par.parent_id) fail('A size cannot have sizes of its own.');
    if (par.category === LUMBER) fail('Coco lumber is measured by dimensions and cannot have sizes.');
    if (!id && par.stock !== 0 && !t.kids(par.id).length)
      fail(`${par.name} still has ${shown(par.stock)} ${par.unit} in stock. Edit it and set its stock to 0 first, then enter that stock as the opening stock of a size.`);
    cname = par.category;
    un = par.unit;
    if (others.some(x => x.parent_id === parId && same(x.name, nm))) fail('This product already has a size with this name.');
  } else {
    const cat = squash(category);
    if (!un) fail('Product unit is required.');
    if (!cat || cat.length > 40) fail('Category name must be 1 to 40 characters.');
    const hit = t.all('categories').find(c => same(c.name, cat));
    cname = hit ? hit.name : cat;
    if (!hit) t.put('categories', { id: ctx.uuid(), name: cat, protected: false });
    if (cname === LUMBER) {
      if (hasKids) fail('Coco lumber cannot have sizes.');
      if (un.toLowerCase() !== 'board feet') fail('Coco lumber must use board feet.');
      un = 'board feet';
    }
    if (others.some(x => !x.parent_id && same(x.name, nm))) fail('A product with this name already exists.');
  }
  if (id) {
    const diff = hasKids ? 0 : round8(st - p.stock);
    const next = t.edit('products', p, { name: nm, category: cname, unit: un, reorder: ro, stock: hasKids ? p.stock : st });
    if (hasKids) t.kids(id).forEach(k => t.edit('products', k, { category: cname, unit: un }));
    if (diff) t.movement({ productId: id, product: t.label(next), type: 'Adjustment', dir: diff > 0 ? 'IN' : 'OUT', qty: Math.abs(diff), unit: un, note: 'Stock corrected in Edit product' });
    return t.result('product', `Edited ${t.label(next)}`, { productId: id });
  }
  const next = t.put('products', { id: ctx.uuid(), name: nm, category: cname, unit: un, stock: st, reorder: ro, removed: false, parent_id: parId, created_at: ctx.now.toISOString() });
  if (st > 0) t.movement({ productId: next.id, product: t.label(next), type: 'Adjustment', dir: 'IN', qty: st, unit: un, note: 'Opening stock' });
  return t.result('product', `Added ${t.label(next)}`, { productId: next.id });
}

function removeProduct(state, { id }, ctx) {
  needAdmin(ctx);
  const t = txn(state, ctx), p = t.product(id);
  if (!p || p.removed) fail('Product not found.');
  const sizes = t.kids(id), name = t.label(p);
  for (const x of [...sizes, p]) {
    if (x.stock > 0) t.movement({ productId: x.id, product: t.label(x), type: 'Adjustment', dir: 'OUT', qty: x.stock, unit: x.unit, note: 'Product removed from inventory' });
    t.edit('products', x, { stock: 0, removed: true });
  }
  return t.result('product', `Deleted ${name}${sizes.length ? ` and ${sizes.length} size(s)` : ''}`);
}

function changeUnit(state, { id, unit }, ctx) {
  needAdmin(ctx);
  let un = clean(unit);
  if (!un) fail('Enter a unit name.');
  const t = txn(state, ctx), p = t.product(id);
  if (!p || p.removed) fail('Product not found.');
  if (p.parent_id) fail("A size uses its parent's unit. Change the unit on the parent product.");
  if (p.category === LUMBER) {
    if (un.toLowerCase() !== 'board feet') fail('Coco lumber stock must remain measured in board feet for automatic dimension calculations.');
    un = 'board feet';
  }
  [p, ...t.all('products').filter(x => x.parent_id === id)].forEach(x => t.edit('products', x, { unit: un }));
  return t.result('product', `Unit of ${p.name} set to ${un}`);
}

function categoryName(t, name, exceptId) {
  const nm = squash(name);
  if (!nm || nm.length > 40) fail('Category name must be 1 to 40 characters.');
  if (t.all('categories').some(c => c.id !== exceptId && same(c.name, nm))) fail('A category with this name already exists.');
  return nm;
}

function addCategory(state, { name }, ctx) {
  needAdmin(ctx);
  const t = txn(state, ctx), nm = categoryName(t, name);
  t.put('categories', { id: ctx.uuid(), name: nm, protected: false });
  return t.result('category', `Added category ${nm}`);
}

function renameCategory(state, { id, name }, ctx) {
  needAdmin(ctx);
  const t = txn(state, ctx), c = t.all('categories').find(x => x.id === id);
  if (!c) fail('Category not found.');
  if (c.protected) fail(`"${c.name}" is a built-in category and cannot be renamed.`);
  const nm = categoryName(t, name, id);
  if (nm === c.name) return t.toChanges();
  t.edit('categories', c, { name: nm });
  t.all('products').filter(p => p.category === c.name).forEach(p => t.edit('products', p, { category: nm }));
  return t.result('category', `Renamed category ${c.name} to ${nm}`);
}

function deleteCategory(state, { id }, ctx) {
  needAdmin(ctx);
  const t = txn(state, ctx), c = t.all('categories').find(x => x.id === id);
  if (!c) fail('Category not found.');
  if (c.protected) fail(`"${c.name}" is a built-in category and cannot be deleted.`);
  const n = t.all('products').filter(p => p.category === c.name && !p.removed).length;
  if (n) fail(`Cannot delete "${c.name}": ${n} product(s) still use it. Move or remove them first.`);
  t.removedCategories.add(id);
  return t.result('category', `Deleted category ${c.name}`);
}

// Undo a sale or stock movement that has NOT been uploaded yet. Nothing is erased: it is marked cancelled.
function cancelEntry(state, { id }, ctx) {
  needAdmin(ctx);
  const entry = state.entries.find(e => e.id === id);
  if (!entry || entry.status !== 'waiting') fail('Only an entry that is still waiting can be cancelled.');
  if (!['sale', 'movement'].includes(entry.kind)) fail('Only sales and stock movements can be cancelled. Fix a product change by editing it again.');
  const t = txn(state, ctx);
  for (const m of state.movements.filter(x => x.entryId === id)) {
    const p = t.product(m.productId);
    if (!p || p.removed || t.kids(p.id).length || p.unit !== m.unit)
      fail(`Cannot cancel: ${m.product} was deleted or changed since. Correct the stock with a new entry instead.`);
    const stock = round8(p.stock + (m.type === 'Received' ? -m.qty : m.qty));
    if (stock < 0) fail(`Cannot cancel: some of the ${m.product} received has already been sold or moved.`);
    t.edit('products', p, { stock });
    t.edit('movements', m, { cancelled: true });
  }
  state.sales.filter(s => s.entryId === id).forEach(s => t.edit('sales', s, { cancelled: true }));
  t.edit('entries', entry, { status: 'cancelled', cancelledBy: ctx.user.name, cancelledAt: ctx.now.toISOString() });
  return t.toChanges();
}

// A new state with a change set applied (the in-memory copy of what the store just wrote).
function apply(state, changes) {
  const next = {};
  for (const s of STORES) {
    const map = new Map(state[s].map(r => [r.id, r]));
    (changes.put[s] || []).forEach(r => map.set(r.id, r));
    (changes.del[s] || []).forEach(id => map.delete(id));
    next[s] = [...map.values()];
  }
  return next;
}

// What "Approve & upload" sends. Products and categories go whole; history only what the cloud does not have yet.
function buildBatch(state) {
  const movements = state.movements.filter(m => !m.up && !m.cancelled);
  const sales = state.sales.filter(s => !s.up && !s.cancelled);
  return {
    p_void: [...state.movements, ...state.sales].filter(r => r.cancelled).map(r => r.id),
    ids: { movements: movements.map(m => m.id), sales: sales.map(s => s.id), entries: state.entries.filter(e => e.status === 'waiting').map(e => e.id) },
    p_categories: state.categories.map(({ id, name, protected: prot }) => ({ id, name, protected: !!prot })),
    p_products: state.products.map(({ id, name, category, unit, stock, reorder, removed, parent_id, created_at }) =>
      ({ id, name, category, unit, stock, reorder, removed, parent_id, created_at })),
    p_movements: movements.map(m => ({ id: m.id, created_at: m.date, product_id: m.productId, product: m.product, type: m.type, dir: m.dir,
      qty: m.qty, unit: m.unit, amount: m.amount, note: m.note, dimensions: m.dimensions, pieces: m.pieces, user_email: m.user })),
    p_sales: sales.map(s => ({ id: s.id, created_at: s.date, total: s.total, customer: s.customer, note: s.note, items: s.items, user_email: s.user })),
  };
}

// Mark only what was in the uploaded batch, so anything recorded meanwhile stays waiting.
function markUploaded(state, ids, at) {
  const pick = (store, list, patch) => { const set = new Set(list); return state[store].filter(r => set.has(r.id)).map(r => ({ ...r, ...patch })); };
  return { put: {
    movements: pick('movements', ids.movements, { up: true }),
    sales: pick('sales', ids.sales, { up: true }),
    entries: pick('entries', ids.entries, { status: 'uploaded', uploadedAt: at }),
  }, del: {} };
}

// Turn rows downloaded from the cloud into device state.
function fromCloud({ products, categories, movements, sales }) {
  const iso = x => new Date(String(x).replace(/(\.\d{3})\d+/, '$1')).toISOString();
  return {
    products: products.map(p => ({ id: p.id, name: p.name, category: p.category, unit: p.unit, stock: Number(p.stock), reorder: Number(p.reorder),
      removed: !!p.removed, parent_id: p.parent_id || null, created_at: iso(p.created_at) })),
    categories: categories.map(c => ({ id: c.id, name: c.name, protected: !!c.protected })),
    movements: movements.map(m => ({ id: m.id, date: iso(m.created_at), productId: m.product_id, product: m.product, type: m.type, dir: m.dir ?? null,
      qty: Number(m.qty), unit: m.unit, amount: Number(m.amount) || 0, note: m.note ?? null, dimensions: m.dimensions ?? null, pieces: m.pieces ?? null,
      user: m.user_email || '', up: true, cancelled: false, entryId: null })),
    sales: sales.map(s => ({ id: s.id, date: iso(s.created_at), total: Number(s.total), customer: s.customer, note: s.note ?? null, items: s.items,
      user: s.user_email || '', up: true, cancelled: false, entryId: null })),
    entries: [],
  };
}

// Backup file. Sign-in details are deliberately left out: the file sits in a public folder.
const makeBackup = (state, meta, at) => JSON.stringify({ app: 'CocoLumberPOS', format: 1, at, meta: { deviceId: meta.deviceId, base: meta.base, unacked: meta.unacked || [] }, state });

function readBackup(text) {
  let b;
  try { b = JSON.parse(text); } catch { fail('This is not a CocoLumber backup file (it cannot be read).'); }
  if (!b || b.app !== 'CocoLumberPOS' || b.format !== 1 || !b.state || !STORES.every(s => Array.isArray(b.state[s]) && b.state[s].every(r => r && r.id)))
    fail('This is not a complete CocoLumber backup file.');
  if (!b.meta?.deviceId || typeof b.meta.base !== 'number') fail('This backup file is missing its device details.');
  return b;
}

globalThis.Core = { STORES, emptyState, apply, recordSale, recordMovement, saveProduct, removeProduct, changeUnit,
  addCategory, renameCategory, deleteCategory, cancelEntry, buildBatch, markUploaded, fromCloud, makeBackup, readBackup, round8, round2 };
})();
