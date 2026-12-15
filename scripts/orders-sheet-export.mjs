// Daily export of site orders (one row per item), stock and GA4 behaviour after search
// into the Google Sheet read by the internal-search reports. Run by cron on the VPS; see README.
//
//   node scripts/orders-sheet-export.mjs              refresh the sheet
//   node scripts/orders-sheet-export.mjs --dry-run    fetch and count only; BigQuery only estimates the scan (free)
//   node scripts/orders-sheet-export.mjs --xlsx=FILE  write a local workbook instead of the sheet
//
// The API key and Google credentials come from the environment and are never
// printed; errors are logged as short messages without request details.
import { writeFile } from 'node:fs/promises';
import { BigQuery } from '@google-cloud/bigquery';
import { GoogleAuth } from 'google-auth-library';
import {
  ORDER_HEADER, STOCK_HEADER, addDays, kyivDay, goodsRef, isGoodsRef, mergeOrderRows, orderRows, refreshFrom, stockRows, upgradeStoredOrderRows,
} from './lib/orders-sheet.mjs';
import {
  OTHER_TERM, SEARCH_HEADER, mergeSearchRows, searchBehaviorSql, searchPlan, searchRows, suffix,
} from './lib/search-behavior.mjs';

const ORDERS_TAB = process.env.ORDERS_SHEET_ORDERS_TAB || 'Замовлення';
const STOCK_TAB = process.env.ORDERS_SHEET_STOCK_TAB || 'Залишки';
const SEARCH_TAB = process.env.ORDERS_SHEET_SEARCH_TAB || 'Поведінка після пошуку';
const FLOOR = process.env.ORDERS_SHEET_START_DATE || '2026-10-01';
const WINDOW_DAYS = Number(process.env.ORDERS_SHEET_WINDOW_DAYS) || 14;
const SEARCH_WINDOW_DAYS = 90;
// How far back to look for the newest daily table GA4 has exported (free metadata calls).
const SEARCH_LOOKBACK_DAYS = 3;
const SEARCH_TOP_TERMS = 300;
// Hard ceiling on what one run may cost: BigQuery rejects the query instead of billing more.
const SEARCH_MAX_BYTES = process.env.SEARCH_BEHAVIOR_MAX_BYTES || '20000000000';
const dryRun = process.argv.includes('--dry-run');
const xlsxPath = process.argv.find((arg) => arg.startsWith('--xlsx='))?.slice(7);

// ── Agromat API ──────────────────────────────────────────────────────────────
const apiBase = (process.env.AGROMAT_API_BASE_URL || 'https://www.agromat.ua/api/v1').replace(/\/$/, '');

async function apiGet(path, params) {
  const apiKey = process.env.AGROMAT_API_KEY;
  if (!apiKey) throw new Error('AGROMAT_API_KEY is not configured');
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      // The trailing slash is required: the upstream redirect drops query parameters.
      const response = await fetch(`${apiBase}${path}?${new URLSearchParams(params)}`, {
        headers: { Accept: 'application/json', 'X-API-Key': apiKey },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`Agromat API ${path} returned ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload?.data) || !Number.isInteger(payload?.meta?.total_pages)) {
        throw new Error(`Agromat API ${path} returned an unexpected payload`);
      }
      return payload;
    } catch (error) {
      lastError = error instanceof Error ? new Error(error.message) : new Error(`Agromat API ${path} failed`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  throw lastError;
}

async function fetchAllPages(path, params, concurrency) {
  const first = await apiGet(path, { ...params, page: '1' });
  const rows = [...first.data];
  for (let start = 2; start <= first.meta.total_pages; start += concurrency) {
    const pages = await Promise.all(Array.from(
      { length: Math.min(concurrency, first.meta.total_pages - start + 1) },
      (_, index) => apiGet(path, { ...params, page: String(start + index) }),
    ));
    for (const page of pages) rows.push(...page.data);
  }
  if (rows.length < first.meta.total) throw new Error(`Agromat API ${path} returned ${rows.length} of ${first.meta.total} rows`);
  return rows;
}

async function fetchOrders(from, to) {
  // date_to is an exclusive midnight bound upstream; movements need per_page <= 50.
  const orders = await fetchAllPages('/orders/', {
    per_page: '50', with_movements: 'true', date_from: addDays(from, -1), date_to: addDays(to, 1),
  }, 4);
  const unique = new Map(orders.map((order) => [String(order.id), order]));
  return [...unique.values()].filter((order) => {
    const day = kyivDay(order.date);
    return day >= from && day <= to;
  });
}

// ── Google Sheets ────────────────────────────────────────────────────────────
let cachedToken;
async function sheets(path, init) {
  const spreadsheetId = process.env.ORDERS_SHEET_ID;
  if (!spreadsheetId) throw new Error('ORDERS_SHEET_ID is not configured');
  if (!cachedToken) {
    const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets'] }).getClient();
    cachedToken = (await client.getAccessToken()).token;
    if (!cachedToken) throw new Error('Google Sheets access token is unavailable');
  }
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${cachedToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) {
    let message = '';
    try { message = String(JSON.parse(text).error?.message || ''); } catch {}
    throw new Error(`Google Sheets HTTP ${response.status}${message ? `: ${message}` : ''}`);
  }
  return text ? JSON.parse(text) : {};
}

const quoted = (tab) => `'${tab.replaceAll("'", "''")}'`;
const column = (count) => String.fromCharCode(64 + count);

async function ensureTab(tab, rowCount, columnCount) {
  const meta = await sheets('?fields=sheets.properties');
  let properties = meta.sheets?.find((sheet) => sheet.properties.title === tab)?.properties;
  if (!properties) {
    const created = await sheets(':batchUpdate', {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tab, gridProperties: { rowCount: Math.max(rowCount, 1000), columnCount, frozenRowCount: 1 } } } }] }),
    });
    properties = created.replies[0].addSheet.properties;
  }
  const grid = properties.gridProperties;
  const requests = [];
  if (grid.rowCount < rowCount) requests.push({ appendDimension: { sheetId: properties.sheetId, dimension: 'ROWS', length: rowCount - grid.rowCount } });
  if (grid.columnCount < columnCount) requests.push({ appendDimension: { sheetId: properties.sheetId, dimension: 'COLUMNS', length: columnCount - grid.columnCount } });
  if (requests.length) await sheets(':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
}

async function readRows(tab, columnCount) {
  const range = encodeURIComponent(`${quoted(tab)}!A2:${column(columnCount)}`);
  const payload = await sheets(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`);
  return payload.values || [];
}

/** Writes header + rows from A1 and clears whatever was left below the new last row. */
async function writeTab(tab, header, rows) {
  await ensureTab(tab, rows.length + 1, header.length);
  const last = column(header.length);
  const values = [header, ...rows];
  // RAW keeps "2026-12-01" and product codes as text instead of letting Sheets reinterpret them.
  for (let start = 0; start < values.length; start += 10_000) {
    const chunk = values.slice(start, start + 10_000);
    const range = encodeURIComponent(`${quoted(tab)}!A${start + 1}:${last}${start + chunk.length}`);
    await sheets(`/values/${range}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: chunk }) });
  }
  const tail = encodeURIComponent(`${quoted(tab)}!A${values.length + 1}:${last}`);
  await sheets(`/values/${tail}:clear`, { method: 'POST', body: '{}' }).catch((error) => {
    // Nothing below the last row: the grid ends exactly at the data.
    if (!/exceeds grid limits/i.test(error.message)) throw error;
  });
}

const storedDays = (rows) => rows.map((row) => String(row[0])).filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort();
const readHeader = async (tab, columnCount) => {
  const range = encodeURIComponent(`${quoted(tab)}!A1:${column(columnCount)}1`);
  return (await sheets(`/values/${range}`)).values?.[0] || [];
};
const readStored = (tab, columnCount) => readRows(tab, columnCount).catch((error) => {
  if (/Unable to parse range/i.test(error.message)) return []; // tab not created yet
  throw error;
});

// ── GA4 export in BigQuery ───────────────────────────────────────────────────
async function exportSearchBehavior(today) {
  const stored = xlsxPath ? [] : await readStored(SEARCH_TAB, SEARCH_HEADER.length).catch((error) => {
    if (dryRun) return []; // a dry run may have no sheet access; estimate one day
    throw error;
  });
  const days = storedDays(stored);
  const project = process.env.BIGQUERY_PROJECT_ID || 'maximal-furnace-385413';
  const dataset = process.env.BIGQUERY_DATASET_ID || 'analytics_321347682';
  const client = new BigQuery({ projectId: project });
  // Table lookups are free metadata calls. They keep the 07:30/08:00 retries and
  // mornings when GA4 has not exported yesterday yet from paying for the same scan again.
  let newestTableDay;
  for (let day = addDays(today, -1); !newestTableDay && day >= addDays(today, -SEARCH_LOOKBACK_DAYS); day = addDays(day, -1)) {
    if ((await client.dataset(dataset).table(`events_${suffix(day)}`).exists())[0]) newestTableDay = day;
  }
  const plan = searchPlan({ today, windowDays: SEARCH_WINDOW_DAYS, lastStoredDay: days.at(-1), newestTableDay });
  if (plan.from === null) {
    // Nothing new to read; only drop days that slid out of the window.
    const values = days[0] < plan.windowStart ? mergeSearchRows(stored, [], plan) : undefined;
    return { values, summary: `search up to date (${days.at(-1) || 'no GA4 daily table yet'}), 0 GB billed` };
  }
  const options = {
    query: searchBehaviorSql(project, dataset),
    params: { fromSuffix: suffix(plan.from), toSuffix: suffix(plan.to), top: SEARCH_TOP_TERMS, other: OTHER_TERM },
    location: process.env.BIGQUERY_LOCATION || 'EU',
    maximumBytesBilled: String(SEARCH_MAX_BYTES),
    labels: { job: 'search-behavior-sheet' },
  };
  const gigabytes = (bytes) => (Number(bytes) / 1e9).toFixed(2);
  if (dryRun) {
    const [estimate] = await client.createQueryJob({ ...options, maximumBytesBilled: undefined, dryRun: true });
    return { summary: `search ${plan.from}..${plan.to} would scan ${gigabytes(estimate.metadata.statistics.totalBytesProcessed)} GB` };
  }
  const [job] = await client.createQueryJob(options);
  const [queryRows] = await job.getQueryResults({ maxResults: 100_000 });
  const [metadata] = await job.getMetadata();
  const values = mergeSearchRows(stored, searchRows(queryRows), plan);
  // An empty result means the GA4 tables were unreadable: keep the tab as it is.
  if (!values.length) throw new Error('BigQuery returned no search rows; the tab was left unchanged');
  return { values, summary: `search ${plan.from}..${plan.to} → ${queryRows.length} rows refreshed, ${values.length} total, ${gigabytes(metadata.statistics.query.totalBytesBilled)} GB billed` };
}

// ── Run ──────────────────────────────────────────────────────────────────────
try {
  const today = kyivDay(new Date());
  const toSheet = !dryRun && !xlsxPath;
  // Widen the grid first: reading a column the tab does not have yet is an API error.
  if (toSheet) await ensureTab(ORDERS_TAB, 1, ORDER_HEADER.length);
  const stored = toSheet ? await readStored(ORDERS_TAB, ORDER_HEADER.length) : [];
  // The day column keeps its place across layouts, so the window is known before the upgrade.
  const storedHeader = stored.length ? await readHeader(ORDERS_TAB, ORDER_HEADER.length) : [];
  const days = storedDays(stored);
  const from = refreshFrom({ today, floor: FLOOR, windowDays: WINDOW_DAYS, firstStoredDay: days[0], lastStoredDay: days.at(-1) });

  const [orders, products] = await Promise.all([
    fetchOrders(from, today),
    fetchAllPages('/products/', { per_page: '200' }, 3),
  ]);
  const categoryByCode = new Map(products.filter((product) => product.code != null)
    .map((product) => [String(product.code), String(product.category?.name || '').trim()]));
  const goodsRefByCode = new Map(products.filter((product) => product.code != null && goodsRef(product.goods_ref))
    .map((product) => [String(product.code), goodsRef(product.goods_ref)]));
  const fresh = orderRows(orders, categoryByCode, goodsRefByCode);
  const orderValues = mergeOrderRows(upgradeStoredOrderRows(storedHeader, stored, goodsRefByCode), fresh, from);
  const stockValues = stockRows(products);
  const refAt = ORDER_HEADER.indexOf('goods_ref');
  const oddRefs = orderValues.filter((row) => !isGoodsRef(row[refAt])).length + stockValues.filter((row) => !isGoodsRef(row[1])).length;
  if (!stockValues.length) throw new Error('Agromat API returned no products; the sheet was left unchanged');

  // The search tab is independent: a BigQuery failure must not hold back orders and stock.
  const search = await exportSearchBehavior(today).catch((error) => ({ error: error instanceof Error ? error.message : 'search behaviour export failed' }));

  if (xlsxPath) {
    const XLSX = await import('xlsx');
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([ORDER_HEADER, ...orderValues]), ORDERS_TAB);
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([STOCK_HEADER, ...stockValues]), STOCK_TAB);
    if (search.values) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([SEARCH_HEADER, ...search.values]), SEARCH_TAB);
    await writeFile(xlsxPath, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  } else if (toSheet) {
    await writeTab(ORDERS_TAB, ORDER_HEADER, orderValues);
    await writeTab(STOCK_TAB, STOCK_HEADER, stockValues);
    if (search.values) await writeTab(SEARCH_TAB, SEARCH_HEADER, search.values);
  }
  console.log(`${new Date().toISOString()} ok${dryRun ? ' (dry run)' : ''}: orders ${from}..${today} → ${fresh.length} rows refreshed, ${orderValues.length} total; stock ${stockValues.length} rows; goods_ref not 7-8 digits: ${oddRefs}${search.summary ? `; ${search.summary}` : ''}`);
  if (search.error) throw new Error(`search behaviour: ${search.error}`);
} catch (error) {
  // Log only the message: error objects can carry request headers.
  console.error(`${new Date().toISOString()} failed: ${error instanceof Error ? error.message : 'orders sheet export failed'}`);
  process.exitCode = 1;
}
