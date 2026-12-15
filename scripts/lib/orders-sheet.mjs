// Pure helpers for the daily "orders for search reports" Google Sheet export.
// Nothing here may read or emit customer data: rows are built only from the
// whitelisted order/item fields below.

export const ORDER_HEADER = ['date', 'order_id', 'sku', 'goods_ref', 'product_name', 'category', 'qty', 'price', 'line_total', 'status', 'source'];
export const STOCK_HEADER = ['sku', 'goods_ref', 'stock_qty', 'in_stock'];

/** ERP goods reference as text; empty when the API gives none. */
export const goodsRef = (value) => (value == null || value === '' ? '' : String(value).trim());
/** The ERP reference is expected to be 7–8 digits, as in the search-assignment sheet. */
export const isGoodsRef = (value) => /^\d{7,8}$/.test(String(value));

const KYIV_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' });

export function kyivDay(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? KYIV_DAY.format(date) : '';
}

export function addDays(day, delta) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** Orders placed on agromat.ua itself; marketplace orders (Rozetka, Prom, ...) are skipped. */
export function isSiteOrder(order) {
  const origin = String(order?.origin?.source || '').trim().toLowerCase();
  return origin === '' || origin === 'site' || origin === 'webshop';
}

/**
 * Collapses the ERP fulfillment stage into the four report statuses.
 * No ERP movement yet, or only the automatic first stage ("Підбір товару") → новий;
 * any later working stage → підтверджений; "Отримано" → виконаний; "Скасований" / return → скасований.
 */
export function reportStatus(order) {
  const current = order?.fulfillment?.current;
  const name = String(current?.name || '').trim().toLocaleLowerCase('uk');
  const stage = Number(current?.stage);
  if (name.includes('скасован') || name.includes('повернення') || stage === 100) return 'скасований';
  if (name.includes('отримано') || stage >= 110) return 'виконаний';
  if (!name || name === 'підбір товару' || stage <= 1) return 'новий';
  return 'підтверджений';
}

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : '';
};

/**
 * One row per order item. `categoryByCode` maps the site product code to its site category;
 * `goodsRefByCode` fills goods_ref for the rare item the orders API returns without one.
 */
export function orderRows(orders, categoryByCode = new Map(), goodsRefByCode = new Map()) {
  const rows = [];
  for (const order of orders) {
    if (!isSiteOrder(order)) continue;
    const date = kyivDay(order.date);
    if (!date) continue;
    const status = reportStatus(order);
    const source = String(order.source?.utm_source || '').trim();
    for (const item of order.items || []) {
      const sku = item.code == null ? '' : String(item.code);
      rows.push([
        date,
        String(order.order_num ?? order.id),
        sku,
        goodsRef(item.goods_ref) || goodsRefByCode.get(sku) || '',
        String(item.name || '').trim(),
        categoryByCode.get(sku) || '',
        number(item.quantity),
        number(item.price),
        number(item.line_total),
        status,
        source,
      ]);
    }
  }
  return rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : Number(a[1]) - Number(b[1])));
}

export function stockRows(products) {
  const rows = [];
  for (const product of products) {
    if (product.deleted || product.code == null) continue;
    const quantity = Number(product.stock?.quantity) || 0;
    rows.push([String(product.code), goodsRef(product.goods_ref), quantity, quantity > 0 ? 'так' : 'ні']);
  }
  return rows.sort((a, b) => Number(a[0]) - Number(b[0]));
}

/**
 * Chooses the first day to re-read. Normally the last `windowDays` days; a gap after
 * downtime is re-read from the last stored day. An empty sheet, or one whose history
 * starts later than `floor` (the floor was moved back), is filled from `floor`.
 */
export function refreshFrom({ today, floor, windowDays, firstStoredDay, lastStoredDay }) {
  if (!lastStoredDay || (firstStoredDay && firstStoredDay > floor)) return floor;
  const windowStart = addDays(today, -windowDays);
  const from = lastStoredDay < windowStart ? lastStoredDay : windowStart;
  return from < floor ? floor : from;
}

/**
 * Rows stored before goods_ref existed have no such column. Insert it after sku,
 * looked up by product code, so rows outside the refresh window match the new header.
 */
export function upgradeStoredOrderRows(storedHeader, rows, goodsRefByCode = new Map()) {
  const at = ORDER_HEADER.indexOf('goods_ref');
  if (!storedHeader?.length || storedHeader[at] === 'goods_ref') return rows;
  return rows.map((row) => [...row.slice(0, at), goodsRefByCode.get(String(row[at - 1])) || '', ...row.slice(at)]);
}

/** Keeps stored rows older than `from` untouched and replaces everything from `from` on. */
export function mergeOrderRows(storedRows, freshRows, from) {
  const kept = storedRows.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(String(row[0])) && String(row[0]) < from);
  return [...kept, ...freshRows.filter((row) => row[0] >= from)];
}
