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

test('lumber sale deducts board feet and records sale, movement and waiting entry', () => {
  const s0 = base();
  const s = run(s0, 'recordSale', { items: [{ product_id: 'lum', qty: 10, price: 50, thick: 2, width: 2, length: 8 }], customer: 'Ana' }, cashier);
  assert.equal(prod(s, 'lum').stock, C.round8(100 - 80 / 3));
  assert.equal(s.sales[0].total, 500);
  assert.equal(s.movements[0].unit, 'board feet');
  assert.match(s.movements[0].note, /Customer: Ana/);
  assert.equal(s.movements[0].user, 'cash@cocopos.app');
  assert.equal(s.entries[0].status, 'waiting');
  assert.equal(prod(s0, 'lum').stock, 100, 'input state is never mutated');
});

test('sale cannot oversell, even across two lines of the same product, and changes nothing', () => {
  const s0 = base();
  assert.throws(() => C.recordSale(s0, { items: [{ product_id: 'bam', qty: 6, price: 1 }, { product_id: 'bam', qty: 6, price: 1 }] }, ctx()), /Not enough stock/);
  assert.equal(prod(s0, 'bam').stock, 10);
});

test('sale requires price and lumber dimensions', () => {
  assert.throws(() => C.recordSale(base(), { items: [{ product_id: 'bam', qty: 1, price: '' }] }, ctx()), /selling price/);
  assert.throws(() => C.recordSale(base(), { items: [{ product_id: 'lum', qty: 1, price: 1 }] }, ctx()), /thickness/);
  assert.throws(() => C.recordSale(base(), { items: [] }, ctx()), /at least one/);
});

test('cashier may sell but nothing else; pending may not even sell', () => {
  for (const [a, args] of [['recordMovement', { productId: 'bam', type: 'Received', qty: 1 }], ['saveProduct', { name: 'x', category: 'Bamboo', unit: 'items' }],
    ['removeProduct', { id: 'bam' }], ['changeUnit', { id: 'bam', unit: 'x' }], ['addCategory', { name: 'x' }], ['cancelEntry', { id: 'x' }]])
    assert.throws(() => C[a](base(), args, ctx(cashier)), /Admins only/, a);
  assert.throws(() => C.recordSale(base(), { items: [{ product_id: 'bam', qty: 1, price: 1 }] }, ctx({ ...cashier, role: 'pending' })), /not approved/);
});

test('stock movements: note and destination rules, never below zero', () => {
  assert.throws(() => C.recordMovement(base(), { productId: 'bam', type: 'Used', qty: 1 }, ctx()), /required note/);
  assert.throws(() => C.recordMovement(base(), { productId: 'bam', type: 'Transferred', qty: 1, note: 'n' }, ctx()), /destination/);
  assert.throws(() => C.recordMovement(base(), { productId: 'bam', type: 'Used', qty: 11, note: 'n' }, ctx()), /Insufficient/);
  assert.throws(() => C.recordMovement(base(), { productId: 'bam', type: 'Sold', qty: 1 }, ctx()), /Invalid/);
  const s = run(base(), 'recordMovement', { productId: 'bam', type: 'Transferred', qty: 4, note: 'order', dest: 'Branch 2' });
  assert.equal(prod(s, 'bam').stock, 6);
  assert.equal(s.movements[0].note, 'To Branch 2 · order');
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
  assert.throws(() => C.recordSale(s, { items: [{ product_id: 'bam', qty: 1, price: 1 }] }, ctx()), /Choose a size/);
  assert.throws(() => C.recordMovement(s, { productId: 'bam', type: 'Received', qty: 1 }, ctx()), /Choose a size/);
  const sold = run(s, 'recordSale', { items: [{ product_id: k.id, qty: 1, price: 3 }] });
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
  let s = run(base(), 'recordSale', { items: [{ product_id: 'bam', qty: 4, price: 10 }] });
  const saleEntry = s.entries[0].id;
  const c = run(s, 'cancelEntry', { id: saleEntry });
  assert.equal(prod(c, 'bam').stock, 10);
  assert.ok(c.movements[0].cancelled && c.sales[0].cancelled);
  assert.equal(c.entries[0].status, 'cancelled');
  assert.equal(c.movements.length, 1, 'nothing erased');
  assert.throws(() => C.cancelEntry(c, { id: saleEntry }, ctx()), /still waiting/);
  let r = run(base(), 'recordMovement', { productId: 'bam', type: 'Received', qty: 5 });
  const rec = r.entries[0].id;
  r = run(r, 'recordSale', { items: [{ product_id: 'bam', qty: 12, price: 1 }] });
  assert.throws(() => C.cancelEntry(r, { id: rec }, ctx()), /already been sold/);
  const del = run(s, 'removeProduct', { id: 'bam' });
  assert.throws(() => C.cancelEntry(del, { id: saleEntry }, ctx()), /deleted or changed/);
});

test('upload batch skips cancelled and already uploaded rows; later work stays waiting', () => {
  let s = run(base(), 'recordSale', { items: [{ product_id: 'bam', qty: 1, price: 1 }] });
  s = run(s, 'recordSale', { items: [{ product_id: 'bam', qty: 2, price: 1 }] });
  s = run(s, 'cancelEntry', { id: s.entries[1].id });
  const b = C.buildBatch(s);
  assert.equal(b.p_movements.length, 1);
  assert.equal(b.p_sales.length, 1);
  assert.equal(b.p_products.length, 2);
  assert.equal(b.p_void.length, 2, 'cancelled movement and sale are voided in the cloud');
  s = run(s, 'recordSale', { items: [{ product_id: 'bam', qty: 3, price: 1 }] }); // recorded while uploading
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
