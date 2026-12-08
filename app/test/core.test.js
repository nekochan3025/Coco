import test from 'node:test';
import assert from 'node:assert/strict';
import '../www/core.js';
const C = globalThis.Core;

let n = 0;
const admin = { name: 'admin', email: 'admin@cocopos.app', role: 'admin' };
const cashier = { name: 'cash', email: 'cash@cocopos.app', role: 'cashier' };
const ctx = (user = admin) => ({ user, now: new Date('2026-12-08T03:00:00Z'), uuid: () => `id${++n}` });

const base = () => ({
  ...C.emptyState(),
  categories: [{ id: 'c1', name: 'Coco lumber', protected: true }, { id: 'c2', name: 'Bamboo', protected: false }],
  products: [
    { id: 'lum', name: 'Coco', category: 'Coco lumber', unit: 'board feet', stock: 100, reorder: 10, removed: false, parent_id: null, created_at: '2026-01-01T00:00:00.000Z' },
    { id: 'bam', name: 'Poles', category: 'Bamboo', unit: 'items', stock: 10, reorder: 2, removed: false, parent_id: null, created_at: '2026-01-01T00:00:00.000Z' },
  ],
});
// run an action and return the new state plus the change set
const run = (state, action, args, user) => { const ch = C[action](state, args, ctx(user)); return Object.assign(C.apply(state, ch), { last: ch }); };
const prod = (s, id) => s.products.find(p => p.id === id);

// one-item shorthand
const move = (type, productId, qty, extra = {}) => ({ type, items: [{ productId, qty }], ...extra });
const lumberLine = { productId: 'lum', qty: 10, thick: 2, width: 2, length: 8 };

test('lumber moves by board feet from size and pieces, both ways, with no money recorded', () => {
  const s0 = base();
  const out = run(s0, 'recordMovement', { type: 'Sold', items: [lumberLine] }, cashier);
  assert.equal(prod(out, 'lum').stock, C.round8(100 - 80 / 3));
  const m = out.movements[0];
  assert.deepEqual([m.type, m.unit, m.qty, m.pieces, m.dimensions, m.amount, m.note], ['Sold', 'board feet', C.round8(80 / 3), 10, '2 × 2 × 8', 0, '10 pcs · 2 × 2 × 8']);
  assert.equal(m.user, 'cash@cocopos.app');
  assert.equal(out.sales.length, 0);
  assert.equal(out.entries[0].status, 'waiting');
  assert.equal(prod(s0, 'lum').stock, 100, 'input state is never mutated');
  const got = run(s0, 'recordMovement', { type: 'Received', items: [lumberLine] });
  assert.equal(prod(got, 'lum').stock, C.round8(100 + 80 / 3));
  assert.equal(got.movements[0].note, '10 pcs · 2 × 2 × 8 · Stock received');
});

test('several items save together or not at all, even two lines of one product', () => {
  const s0 = base();
  const two = (a, b) => ({ type: 'Sold', items: [{ productId: 'bam', qty: a }, { productId: 'bam', qty: b }] });
  assert.throws(() => C.recordMovement(s0, two(6, 6), ctx()), /Not enough stock/);
  assert.equal(prod(s0, 'bam').stock, 10);
  const s = run(s0, 'recordMovement', { type: 'Sold', items: [{ productId: 'bam', qty: 6 }, lumberLine] });
  assert.equal(s.movements.length, 2);
  assert.equal(s.entries.length, 1, 'one entry, cancelled together');
  const c = run(s, 'cancelEntry', { id: s.entries[0].id });
  assert.deepEqual([prod(c, 'bam').stock, prod(c, 'lum').stock], [10, 100]);
  assert.throws(() => C.recordMovement(s0, { type: 'Sold', items: [] }, ctx()), /at least one/);
  for (const qty of ['', 0, -1, Infinity, 'abc']) assert.throws(() => C.recordMovement(s0, move('Received', 'bam', qty), ctx()), /quantity/, String(qty));
  assert.throws(() => C.recordMovement(s0, move('Received', 'lum', 1), ctx()), /thickness/);
  assert.throws(() => C.recordMovement(s0, { type: 'Received', items: [{ ...lumberLine, length: Infinity }] }, ctx()), /thickness/);
});

test('cashier records stock out only; pending records nothing', () => {
  for (const type of ['Sold', 'Transferred', 'Used', 'Returned to supplier'])
    assert.equal(prod(run(base(), 'recordMovement', move(type, 'bam', 1, { note: 'n', dest: 'd' }), cashier), 'bam').stock, 9, type);
  for (const [a, args] of [['recordMovement', move('Received', 'bam', 1)], ['saveProduct', { name: 'x', category: 'Bamboo', unit: 'items' }],
    ['removeProduct', { id: 'bam' }], ['changeUnit', { id: 'bam', unit: 'x' }], ['addCategory', { name: 'x' }], ['cancelEntry', { id: 'x' }]])
    assert.throws(() => C[a](base(), args, ctx(cashier)), /Admins only/, a);
  assert.throws(() => C.recordMovement(base(), move('Sold', 'bam', 1), ctx({ ...cashier, role: 'pending' })), /not approved/);
});

test('stock movements: note and destination rules, never below zero', () => {
  assert.throws(() => C.recordMovement(base(), move('Used', 'bam', 1), ctx()), /required note/);
  assert.throws(() => C.recordMovement(base(), move('Transferred', 'bam', 1, { note: 'n' }), ctx()), /destination/);
  assert.throws(() => C.recordMovement(base(), move('Used', 'bam', 11, { note: 'n' }), ctx()), /Not enough stock/);
  assert.throws(() => C.recordMovement(base(), move('Adjustment', 'bam', 1, { note: 'n' }), ctx()), /Invalid/);
  assert.equal(run(base(), 'recordMovement', move('Sold', 'bam', 1)).movements[0].note, null, 'note is optional for Sold');
  const s = run(base(), 'recordMovement', move('Transferred', 'bam', 4, { note: 'order', dest: 'Branch 2' }));
  assert.equal(prod(s, 'bam').stock, 6);
  assert.equal(s.movements[0].note, 'To Branch 2 · order');
  assert.equal(s.entries[0].summary, 'Transferred: Poles × 4 items');
});

test('sizes: parent with stock is blocked, sizes inherit, parent cannot be sold', () => {
  assert.throws(() => C.saveProduct(base(), { name: '4mm', parentId: 'bam' }, ctx()), /set its stock to 0/);
  let s = run(base(), 'saveProduct', { id: 'bam', name: 'Poles', category: 'Bamboo', unit: 'items', stock: 0, reorder: 2 });
  assert.equal(s.movements[0].dir, 'OUT');
  s = run(s, 'saveProduct', { name: '4mm', parentId: 'bam', stock: 5 });
  const k = s.products.find(p => p.name === '4mm');
  assert.deepEqual([k.category, k.unit, k.stock, k.parent_id], ['Bamboo', 'items', 5, 'bam']);
  assert.throws(() => C.saveProduct(s, { name: '4MM', parentId: 'bam' }, ctx()), /already has a size/);
  assert.throws(() => C.saveProduct(s, { name: 'x', parentId: k.id }, ctx()), /sizes of its own/);
  assert.throws(() => C.saveProduct(s, { name: 'x', parentId: 'lum' }, ctx()), /Coco lumber/);
  assert.throws(() => C.recordMovement(s, move('Sold', 'bam', 1), ctx()), /Choose a size/);
  assert.throws(() => C.recordMovement(s, move('Received', 'bam', 1), ctx()), /Choose a size/);
  const sold = run(s, 'recordMovement', move('Sold', k.id, 1));
  assert.equal(sold.movements.at(-1).product, 'Poles · 4mm');
  assert.throws(() => C.changeUnit(s, { id: k.id, unit: 'sheets' }, ctx()), /parent/);
  const u = run(s, 'changeUnit', { id: 'bam', unit: 'sheets' });
  assert.equal(prod(u, k.id).unit, 'sheets');
  const gone = run(s, 'removeProduct', { id: 'bam' });
  assert.ok(prod(gone, 'bam').removed && prod(gone, k.id).removed);
  assert.equal(gone.movements.at(-1).qty, 5, 'leftover stock written off');
});

test('product save: typed categories are reused or created; failed save creates nothing', () => {
  let s = run(base(), 'saveProduct', { name: 'Nails', category: '  Hard   ware ', unit: 'bags', stock: 3 });
  assert.ok(s.categories.some(c => c.name === 'Hard ware'));
  assert.equal(s.movements[0].note, 'Opening stock');
  s = run(base(), 'saveProduct', { name: 'Beam', category: 'coco LUMBER', unit: 'board feet' });
  assert.equal(s.products.at(-1).category, 'Coco lumber');
  assert.equal(s.categories.length, 2);
  assert.throws(() => C.saveProduct(base(), { name: 'x', category: 'Coco lumber', unit: 'items' }, ctx()), /board feet/);
  const s0 = base();
  assert.throws(() => C.saveProduct(s0, { name: 'POLES', category: 'Ghost', unit: 'items' }, ctx()), /already exists/);
  assert.equal(s0.categories.length, 2);
});

test('categories: protected, duplicates, rename moves products, delete only when empty', () => {
  assert.throws(() => C.renameCategory(base(), { id: 'c1', name: 'x' }, ctx()), /built-in/);
  assert.throws(() => C.deleteCategory(base(), { id: 'c1' }, ctx()), /built-in/);
  assert.throws(() => C.addCategory(base(), { name: 'bamboo' }, ctx()), /already exists/);
  assert.throws(() => C.addCategory(base(), { name: ' ' }, ctx()), /1 to 40/);
  assert.throws(() => C.deleteCategory(base(), { id: 'c2' }, ctx()), /still use it/);
  const s = run(base(), 'renameCategory', { id: 'c2', name: 'Bamboos' });
  assert.equal(prod(s, 'bam').category, 'Bamboos');
  const d = run(run(s, 'removeProduct', { id: 'bam' }), 'deleteCategory', { id: 'c2' });
  assert.equal(d.categories.length, 1);
});

test('cancel returns stock, keeps the record, and refuses unsafe cases', () => {
  let s = run(base(), 'recordMovement', move('Sold', 'bam', 4));
  const out = s.entries[0].id;
  const c = run(s, 'cancelEntry', { id: out });
  assert.equal(prod(c, 'bam').stock, 10);
  assert.ok(c.movements[0].cancelled);
  assert.equal(c.entries[0].status, 'cancelled');
  assert.equal(c.movements.length, 1, 'nothing erased');
  assert.throws(() => C.cancelEntry(c, { id: out }, ctx()), /still waiting/);
  let r = run(base(), 'recordMovement', move('Received', 'bam', 5));
  const rec = r.entries[0].id;
  r = run(r, 'recordMovement', move('Sold', 'bam', 12));
  assert.throws(() => C.cancelEntry(r, { id: rec }, ctx()), /already been sold/);
  const del = run(s, 'removeProduct', { id: 'bam' });
  assert.throws(() => C.cancelEntry(del, { id: out }, ctx()), /deleted or changed/);
});

// what version 10 left on a device: a sale entry, its movement (with an amount) and a row in 'sales'
const v10Sale = (id, qty) => ({ stockAfter: 10 - qty,
  entry: { id: 'e' + id, at: '2026-12-08T01:00:00.000Z', user: 'cash', userEmail: cashier.email, status: 'waiting', kind: 'sale', summary: `Sale ₱5.00: Poles × ${qty}` },
  movement: { id: 'm' + id, date: '2026-12-08T01:00:00.000Z', productId: 'bam', product: 'Poles', type: 'Sold', dir: null, qty, unit: 'items', amount: 5, note: null, dimensions: null, pieces: qty, user: cashier.email, up: false, cancelled: false, entryId: 'e' + id },
  sale: { id: 's' + id, date: '2026-12-08T01:00:00.000Z', total: 5, customer: 'Walk-in', note: null, items: [], user: cashier.email, up: false, cancelled: false, entryId: 'e' + id } });
const withV10Sale = () => { const v = v10Sale(1, 3), s = base(); s.products[1].stock = v.stockAfter; return { ...s, entries: [v.entry], movements: [v.movement], sales: [v.sale] }; };

test('a version 10 sale still waiting can be uploaded or cancelled', () => {
  const b = C.buildBatch(withV10Sale());
  assert.deepEqual([b.p_movements.length, b.p_sales.length, b.p_movements[0].amount], [1, 1, 5]);
  const c = run(withV10Sale(), 'cancelEntry', { id: 'e1' });
  assert.equal(prod(c, 'bam').stock, 10);
  assert.ok(c.movements[0].cancelled && c.sales[0].cancelled);
});

test('upload batch skips cancelled and already uploaded rows; later work stays waiting', () => {
  let s = run(withV10Sale(), 'recordMovement', move('Sold', 'bam', 2));
  s = run(s, 'cancelEntry', { id: 'e1' });
  const b = C.buildBatch(s);
  assert.equal(b.p_movements.length, 1);
  assert.equal(b.p_sales.length, 0);
  assert.equal(b.p_products.length, 2);
  assert.equal(b.p_void.length, 2, 'cancelled movement and sale are voided in the cloud');
  s = run(s, 'recordMovement', move('Sold', 'bam', 3)); // recorded while uploading
  s = C.apply(s, C.markUploaded(s, b.ids, 'now'));
  assert.deepEqual(s.entries.map(e => e.status).sort(), ['cancelled', 'uploaded', 'waiting']);
  assert.equal(C.buildBatch(s).p_movements.length, 1);
});

test('cloud rows convert, and backups round-trip and reject junk', () => {
  const st = C.fromCloud({ categories: [{ id: 'c', name: 'A', protected: true }],
    products: [{ id: 'p', name: 'n', category: 'A', unit: 'u', stock: '5.50', reorder: '0', removed: false, parent_id: null, created_at: '2026-12-05T05:25:27.163313+00:00' }],
    movements: [{ id: 'm', created_at: '2026-12-05T05:25:27.1+00:00', product_id: 'p', product: 'n', type: 'Sold', qty: '1', unit: 'u', amount: '2' }], sales: [] });
  assert.equal(st.products[0].stock, 5.5);
  assert.equal(st.movements[0].up, true);
  const text = C.makeBackup(st, { deviceId: 'd', base: 3 }, 'now');
  assert.deepEqual(C.readBackup(text).state, st);
  assert.throws(() => C.readBackup('nonsense'), /not a CocoLumber/);
  assert.throws(() => C.readBackup('{"app":"CocoLumberPOS","format":1,"state":{}}'), /complete/);
});
