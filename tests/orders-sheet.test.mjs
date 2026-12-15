import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORDER_HEADER, kyivDay, mergeOrderRows, orderRows, refreshFrom, reportStatus, stockRows, upgradeStoredOrderRows,
} from '../scripts/lib/orders-sheet.mjs';

const order = (overrides = {}) => ({
  id: 7, order_num: 415323, date: '2026-12-14T23:30:00+00:00',
  origin: { source: 'site' }, source: { utm_source: 'google' },
  customer: { first_name: 'Імʼя', last_name: 'Прізвище', phone: '+380000000000', email: 'person@example.com' },
  delivery: { address: 'вул. Тестова, 1' }, comments: 'подзвоніть',
  fulfillment: { current: { name: 'Комплектується', stage: 5 } },
  items: [{ code: 326023, goods_ref: 15371795, sku: null, name: ' Мозаїка ', quantity: 4.066, price: 1189, line_total: 4834.45 }],
  ...overrides,
});

test('order rows use the Kyiv creation day and carry no customer data', () => {
  const rows = orderRows([order()], new Map([['326023', 'Мозаїка']]));
  assert.deepEqual(rows, [['2026-12-15', '415323', '326023', '15371795', 'Мозаїка', 'Мозаїка', 4.066, 1189, 4834.45, 'підтверджений', 'google']]);
  assert.equal(rows[0].length, ORDER_HEADER.length);
  assert.doesNotMatch(JSON.stringify(rows), /Прізвище|380000000000|example\.com|Тестова|подзвоніть/);
});

test('marketplace orders are skipped', () => {
  assert.equal(orderRows([order({ origin: { source: 'rozetka' } })]).length, 0);
  assert.equal(orderRows([order({ origin: null })]).length, 1);
});

test('fulfillment stages collapse into four statuses', () => {
  const status = (current) => reportStatus({ fulfillment: current ? { current } : null });
  assert.equal(status(null), 'новий');
  assert.equal(status({ name: 'Підбір товару', stage: 1 }), 'новий');
  assert.equal(status({ name: 'Відправлення НП', stage: 48 }), 'підтверджений');
  assert.equal(status({ name: 'Частково отримано', stage: 110 }), 'виконаний');
  assert.equal(status({ name: 'Скасований', stage: 100 }), 'скасований');
});

test('refresh window: empty sheet starts at the floor, gaps are re-read', () => {
  const base = { today: '2026-12-30', floor: '2026-12-01', windowDays: 14 };
  assert.equal(refreshFrom({ ...base, lastStoredDay: undefined }), '2026-12-01');
  assert.equal(refreshFrom({ ...base, lastStoredDay: '2026-12-29' }), '2026-12-16');
  assert.equal(refreshFrom({ ...base, lastStoredDay: '2026-12-10' }), '2026-12-10');
  assert.equal(refreshFrom({ ...base, today: '2026-12-05', lastStoredDay: '2026-12-04' }), '2026-12-01');
  // The floor was moved back: history is filled once, then the usual window applies.
  const moved = { ...base, floor: '2026-10-01', lastStoredDay: '2026-12-29' };
  assert.equal(refreshFrom({ ...moved, firstStoredDay: '2026-12-01' }), '2026-10-01');
  assert.equal(refreshFrom({ ...moved, firstStoredDay: '2026-10-01' }), '2026-12-16');
});

test('merge keeps older rows and replaces the refreshed window', () => {
  const stored = [['2026-12-01', '1'], ['2026-12-16', '2'], ['', 'junk']];
  const fresh = [['2026-12-16', '2b'], ['2026-12-17', '3']];
  assert.deepEqual(mergeOrderRows(stored, fresh, '2026-12-16'), [['2026-12-01', '1'], ['2026-12-16', '2b'], ['2026-12-17', '3']]);
});

test('stock rows skip deleted products', () => {
  const rows = stockRows([
    { code: 20, goods_ref: 15371795, stock: { quantity: 3 } }, { code: 3, stock: { quantity: 0 } }, { code: 5, deleted: true, stock: { quantity: 9 } },
  ]);
  assert.deepEqual(rows, [['3', '', 0, 'ні'], ['20', '15371795', 3, 'так']]);
});

test('kyivDay tolerates bad input', () => {
  assert.equal(kyivDay('nope'), '');
});

test('goods_ref falls back to the catalog and old rows gain the column', () => {
  const noRef = order({ items: [{ code: 326023, name: 'Мозаїка', quantity: 1, price: 1, line_total: 1 }] });
  const refs = new Map([['326023', '15371795']]);
  assert.equal(orderRows([noRef], new Map(), refs)[0][3], '15371795');
  const old = [['2026-12-01', '1', '326023', 'Мозаїка', 'Мозаїка', 1, 1, 1, 'новий', ''], ['2026-12-01', '2', '999', 'Інше', '', 1, 1, 1, 'новий', '']];
  const oldHeader = ['date', 'order_id', 'sku', 'product_name'];
  const upgraded = upgradeStoredOrderRows(oldHeader, old, refs);
  assert.deepEqual(upgraded.map((row) => row.slice(2, 5)), [['326023', '15371795', 'Мозаїка'], ['999', '', 'Інше']]);
  assert.equal(upgraded[0].length, ORDER_HEADER.length);
  assert.equal(upgradeStoredOrderRows(ORDER_HEADER, upgraded, refs), upgraded);
});
