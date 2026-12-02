import test from "node:test";
import assert from "node:assert/strict";
import { sourceLoader } from "./helpers/load-source.mjs";

// A promo price is recognised by the discount, not the catalog's is_on_sale flag.
const PROMO = { isOnSale: false, discountPct: 20, priceBase: 125 };
const product = (id, changes = {}) => ({
  id, code: 1000 + id, goodsRef: 2000 + id, name: `Product ${id}`,
  categoryId: 1, categoryName: "Плитка", categoryPath: "Плитка",
  brand: "Brand", brandId: 1, statusId: 5, statusName: "В наявності",
  deleted: false, isOnSale: false, firstSeenAt: "2026-08-01", statusHistory: [],
  imagesCount: 1, reviewsCount: 0, attributesCount: 0, price: 100, stockQty: 1,
  ...changes,
});
const inactiveAt = (at) => ({ at, from: 5, to: 1 });
const sanitary = { categoryId: 2, categoryName: "Сантехніка", categoryPath: "Сантехніка" };
const routeName = "@/app/api/products/dashboard-v2/route";
const plain = (value) => JSON.parse(JSON.stringify(value));

function setup({ products = [], snapshots = {}, ctr = [], failCtr = false, tracking } = {}) {
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : ["2026-09-29T12:00:00Z"])); }
  }
  const load = sourceLoader({
    globals: { Date: FixedDate },
    append: { [routeName]: "\nexport { buildDashboard, categoryCtrMonths, dateInKyiv };" },
    mocks: {
      "next/server": { NextResponse: class { constructor(value) { this.value = JSON.parse(value); } } },
      "@google-cloud/bigquery": { BigQuery: class {} },
      "@/lib/server-result-cache": { getServerResult: async ({ load }) => ({ value: await load(), status: "miss" }) },
      "@/lib/bigquery-result-cache": { readThroughBigQueryCache: async () => {
        if (failCtr) throw new Error("GA4 unavailable");
        return ctr;
      } },
      "@/lib/product-inactive-tracking": {
        isInactiveProduct: (product) => product.deleted || ![3, 5].includes(product.statusId),
        readInactiveTracking: () => tracking === undefined ? {
          month: "2026-09", trackedIds: products.map((product) => product.id),
          baseline: (snapshots["2026-08-31"] || []).filter((product) => product.deleted || ![3, 5].includes(product.statusId)),
          baselineAt: "2026-08-31T20:00:00Z",
        } : tracking,
      },
      "@/lib/content-reviews-store": { listContentProductReviews: async () => [] },
      "@/lib/new-product-assignments-store": { listAssignedNewProductCodes: async () => new Set() },
      "@/lib/products-store": {
        readAllLite: async () => products,
        readLiteSyncedAt: async () => "2026-09-29T08:00:00Z",
        readSyncState: async () => ({ state: "ok" }),
        listSnapshotDates: async () => Object.keys(snapshots).sort().reverse().map((date) => ({ date })),
        readDailySnapshot: async (date) => ({ products: snapshots[date] }),
        readProductAttributeIndex: async () => new Map(),
        readRequiredAttrs: async () => ({}),
      },
    },
  });
  const route = load(routeName);
  const dashboard = async (metric, segment = "tile", scope = "current", extra = {}) => plain(await route.buildDashboard({
    view: "overview", includeAnalytics: false, statusId: null, limit: 100,
    overviewSelection: metric ? { metric, segment, scope } : null, ...extra,
  }));
  return { dashboard, route, load };
}

test("inactive KPI counts current state against the previous month end, subtracting recoveries", async () => {
  const products = [
    product(1, { statusId: 1, statusHistory: [inactiveAt("2026-09-10")] }),
    product(2, { statusHistory: [{ at: "2026-09-12", from: 1, to: 5 }, inactiveAt("2026-09-10")] }),
    product(3, { statusHistory: [{ at: "2026-09-20", from: 1, to: 5 }] }),
    product(4, { deleted: true }),
    product(5, { ...sanitary, statusId: 1 }),
    product(6, { statusId: 1 }),
  ];
  const baseline = [product(1), product(2), product(3, { statusId: 1 }), product(4),
    product(5, { ...sanitary, statusId: 1 }), product(6, { statusId: 1 })];
  const { dashboard } = setup({ products, snapshots: {
    "2026-08-31": baseline,
    "2026-09-28": products,
  } });
  const current = await dashboard("inactiveProducts");
  assert.deepEqual(current.rows.map((row) => row.id).sort(), [1, 4, 6]);
  assert.equal(current.total, current.metrics.inactiveProducts.tile);
  const changes = await dashboard("inactiveProducts", "tile", "changes");
  assert.deepEqual(changes.rows.map((row) => [row.id, row.overviewContribution]), [[1, 1], [4, 1], [3, -1]]);
  assert.equal(changes.overviewDrilldown.delta, 1);
  assert.equal(changes.metrics.inactiveProducts.deltaTile, 1);
  assert.equal(changes.overviewDrilldown.previousTo, "2026-08-31");
  assert.equal((await dashboard("inactiveProducts", "sanitary")).total, 1);
  assert.deepEqual((await dashboard("inactiveProducts", "tile", "removed")).rows.map((row) => row.id), [3]);
});

test("tracking starts at zero and excludes legacy inactive products", async () => {
  const { dashboard } = setup({ products: [product(1, { statusId: 1 }), product(2, { deleted: true }), product(3)],
    tracking: { month: "2026-09", trackedIds: [], baseline: [], baselineAt: "2026-09-29T12:00:00Z" } });
  const result = await dashboard("inactiveProducts");
  assert.equal(result.total, 0);
  assert.equal(result.metrics.inactiveProducts.tile, 0);
  assert.equal(result.metrics.inactiveProducts.sanitary, 0);
  assert.equal(result.metrics.inactiveProducts.deltaTile, 0);
});

test("only tracked products affect the live balance and prior month comparison", async () => {
  const { dashboard } = setup({ products: [
    product(1, { statusId: 1 }), // legacy inactive: excluded
    product(2), // tracked but recovered
    product(3, { statusId: 1 }), // tracked and still inactive
    product(4, { ...sanitary, statusId: 1 }),
  ], tracking: {
    month: "2026-09", trackedIds: [2, 3, 4], baselineAt: "2026-08-31T20:00:00Z",
    baseline: [product(2, { statusId: 1 }), product(3, { statusId: 1 })],
  } });
  const result = await dashboard("inactiveProducts", "tile", "changes");
  assert.equal(result.metrics.inactiveProducts.tile, 1);
  assert.equal(result.metrics.inactiveProducts.deltaTile, -1);
  assert.equal(result.metrics.inactiveProducts.sanitary, 1);
  assert.deepEqual(result.rows.map((row) => [row.id, row.overviewContribution]), [[2, -1]]);
});

test("new products use the KPI's date, availability and hidden-batch rules and deduplicate IDs", async () => {
  const fresh = product(1, { firstSeenAt: "2026-09-29" });
  const { dashboard } = setup({ products: [
    fresh, fresh,
    product(2, { firstSeenAt: "2026-09-03" }),
    product(3, { firstSeenAt: "2026-09-10", statusId: 3 }),
    product(4, { firstSeenAt: "2026-09-11", deleted: true }),
    product(5, { ...sanitary, firstSeenAt: "2026-09-12" }),
  ], snapshots: { "2026-09-28": [product(6, { firstSeenAt: "2026-09-15" })] } });
  const result = await dashboard("newProducts");
  assert.deepEqual(result.rows.map((row) => row.id), [1]);
  assert.equal(result.total, result.metrics.newProducts.tile);
  assert.equal(result.metrics.newProducts.sanitary, 1);
  const changes = await dashboard("newProducts", "tile", "changes");
  assert.equal(changes.total, 2);
  assert.equal(changes.overviewDrilldown.delta, 0);
  assert.equal(changes.rows.find((row) => row.id === 6).overviewHistorical, true);
});

test("promotion losses retain removed snapshot products and current status; pagination and facets use the cohort", async () => {
  const { dashboard } = setup({ products: [product(1), product(3, PROMO), product(4)], snapshots: {
    "2026-08-31": [],
    "2026-09-28": [product(1, PROMO), product(2, PROMO)],
  } });
  const result = await dashboard("promoProducts", "tile", "changes");
  assert.equal(result.metrics.promoProducts.deltaTile, -1);
  assert.equal(result.total, 3);
  assert.equal(result.rows.find((row) => row.id === 1).isOnSale, false);
  assert.equal(result.rows.find((row) => row.id === 2).overviewHistorical, true);
  assert.equal(result.facets.categories[0].count, 3);
  const paged = await dashboard("promoProducts", "tile", "changes", { page: 2, limit: 1 });
  assert.equal(paged.rows.length, 1);
  assert.equal(paged.totalPages, 3);
  const searched = await dashboard("promoProducts", "tile", "changes", { search: "Product 2" });
  assert.equal(searched.total, 1);
  assert.equal(searched.rows[0].id, 2);
  assert.equal(searched.overviewDrilldown.delta, -1);
  assert.equal((await dashboard(null)).total, 3);
});

test("CTR drilldown uses the scored GA4 goods_refs, impression threshold and both directions", async () => {
  const ctr = [];
  for (const [id, before, after, impressions] of [[1, 2, 4, 20], [2, 4, 2, 20], [3, 2, 2, 20], [4, 1, 2, 19], [5, 1, 2, 30]]) {
    ctr.push({ goods_ref: 2000 + id, period: "previous", impressions, clicks: before });
    ctr.push({ goods_ref: 2000 + id, period: "current", impressions, clicks: after });
  }
  ctr.push({ goods_ref: 99999, period: "current", impressions: 100, clicks: 30 });
  const { dashboard } = setup({ products: [1, 2, 3, 4].map((id) => product(id)).concat(product(5, sanitary)), ctr });
  const current = await dashboard("ctr");
  assert.equal(current.total, 4);
  assert.equal(current.metrics.ctr.improvedTile, 1);
  assert.equal(current.metrics.ctr.declinedTile, 1);
  const changed = await dashboard("ctr", "tile", "changes");
  assert.deepEqual(changed.rows.map((row) => [row.id, row.overviewContribution]), [[1, 1], [2, -1]]);
  assert.equal(changed.overviewDrilldown.delta, changed.metrics.ctr.deltaTile);
  assert.equal((await dashboard("ctr", "sanitary", "added")).rows[0].id, 5);
});

test("unavailable CTR, missing snapshots and invalid selectors do not return unrelated products", async () => {
  const { dashboard, load } = setup({ products: [product(1)], failCtr: true });
  const result = await dashboard("ctr");
  assert.equal(result.total, 0);
  assert.equal(result.overviewDrilldown.available, false);
  assert.equal((await dashboard("promoProducts", "tile", "changes")).total, 0);
  const { normalizeOverviewSelection } = load("@/lib/product-overview-drilldown");
  for (const value of [null, "ctr", {}, { metric: "promoProducts", segment: "all", scope: "changes" }]) {
    assert.equal(normalizeOverviewSelection(value), null);
  }
});

test("GET and POST carry drilldown filters through the response cache", async () => {
  const { route } = setup({ products: [product(1, PROMO), product(2)], snapshots: {"2026-08-31": []} });
  const result = await route.POST({ json: async () => ({ view: "overview", includeAnalytics: false,
    overviewSelection: { metric: "promoProducts", segment: "tile", scope: "current" } }) });
  assert.equal(result.value.total, 1);
  const get = await route.GET({ url: "http://localhost/api/products/dashboard-v2?analytics=0&overviewMetric=promoProducts&overviewSegment=tile&overviewScope=current" });
  assert.equal(get.value.total, 1);
  assert.equal(get.value.rows[0].id, 1);
});

test("segment moves contribute to both segment balances", () => {
  const { load } = setup();
  const { buildOverviewCohorts, overviewMetric } = load("@/lib/product-overview-drilldown");
  const cohorts = buildOverviewCohorts([product(1, sanitary)], [product(1)]);
  const { segments, ...totals } = plain(overviewMetric(cohorts));
  assert.equal(segments.sanitary.delta, 1);
  assert.deepEqual(totals, { tile: 0, sanitary: 1, deltaTile: -1, deltaSanitary: 1 });
});

test("promotion drilldown uses exact product codes, preserves empty selections, and exports the complete filtered list", async () => {
  const products = [product(1), product(2, { id: 1001, goodsRef: 1001 }), product(3, { brandId: 2 }), product(4)];
  const { dashboard, route } = setup({ products });
  const listed = await dashboard(null, 'tile', 'current', { promotionCodes: [1001, 1003], limit: 1 });
  assert.equal(listed.total, 2);
  assert.equal(listed.rows.length, 1);
  assert.equal(listed.rows[0].code, 1001);
  const exported = await dashboard(null, 'tile', 'current', { promotionCodes: [1001, 1003], exportAll: true, limit: 250000 });
  assert.deepEqual(exported.rows.map(row => row.code).sort(), [1001, 1003]);
  const narrowed = await dashboard(null, 'tile', 'current', { promotionCodes: [1001, 1003], brandId: 2, exportAll: true });
  assert.deepEqual(narrowed.rows.map(row => row.code), [1003]);
  assert.equal((await dashboard(null, 'tile', 'current', { promotionCodes: [] })).total, 0);
  const posted = await route.POST({ json: async () => ({ view: 'overview', includeAnalytics: false, promotionCodes: [1003] }) });
  assert.deepEqual(posted.value.rows.map(row => row.code), [1003]);
});


test("additional categories have distinct counts and drilldowns", async () => {
  const categories = ["Напольні покриття", "Зарядні станції", "Будівельна хімія / Клей для плитки"];
  const products = categories.map((categoryName, i) => product(i + 1, {
    categoryName, categoryPath: categoryName, firstSeenAt: "2026-09-15",
  }));
  const { dashboard } = setup({ products });
  for (const [i, segment] of ["flooring", "power", "chemicals"].entries()) {
    const result = await dashboard("newProducts", segment);
    assert.deepEqual(result.rows.map((row) => row.id), [i + 1]);
    assert.equal(result.metrics.newProducts.segments[segment].count, 1);
    assert.equal(result.metrics.newProducts.sanitary, 0);
  }
});

test("active products require a transition to Buy in the current Kyiv month and current availability", async () => {
  const transition = { at: "2026-09-10T10:00:00Z", from: 3, to: 5 };
  const products = [
    product(1, { statusHistory: [transition] }), product(2),
    product(3, { statusId: 1, statusHistory: [transition] }),
    product(4, { deleted: true, statusHistory: [transition] }),
    product(5, { statusHistory: [{ ...transition, at: "2026-08-15" }] }),
    product(6, { statusHistory: [transition, transition] }),
  ];
  const { dashboard } = setup({ products });
  const result = await dashboard("activeProducts");
  assert.deepEqual(result.rows.map((row) => row.id).sort(), [1, 6]);
  assert.equal(result.metrics.activeProducts.tile, 2);
});


test("all six categories have independent CTR, changes and drilldowns", async () => {
  const names = ["Плитка", "Сантехніка", "Підлогові покриття", "Зарядні станції", "Будівельна хімія / Клей для плитки", "Освітлення"];
  const segments = ["tile", "sanitary", "flooring", "power", "chemicals", "other"];
  const products = names.map((name, i) => product(i + 1, {categoryName: name, categoryPath: name}));
  const ctr = products.flatMap((p, i) => [
    {goods_ref: p.goodsRef, period: "previous", impressions: 100, clicks: 10},
    {goods_ref: p.goodsRef, period: "current", impressions: 100, clicks: i % 2 ? 5 : 20},
  ]);
  const { dashboard } = setup({ products, ctr });
  for (const [i, segment] of segments.entries()) {
    const result = await dashboard("ctr", segment, i % 2 ? "removed" : "added");
    assert.deepEqual(result.rows.map(p => p.id), [i + 1]);
    assert.equal(result.metrics.ctr.segments[segment].ctr, i % 2 ? 5 : 20);
    assert.equal(result.metrics.ctr.segments[segment].change, i % 2 ? -5 : 10);
    const promo = await dashboard("newProducts", segment);
    assert.equal(promo.metrics.newProducts.sanitary, 0);
  }
  const other = await dashboard("ctr", "other", "current");
  assert.equal(other.total, 1);
  assert.equal(other.metrics.ctr.benchmark, 12.5);
});


test("monthly reset excludes ongoing promotions and previous-month inactive cohorts", async () => {
  const { dashboard } = setup({
    products: [product(1, PROMO), product(2, PROMO), product(3, {statusId: 1})],
    snapshots: {"2026-08-31": [product(1, PROMO), product(3, {statusId: 1})]},
    tracking: {month: "2026-08", trackedIds: [3], current: [product(3, {statusId: 1})], syncedAt: "2026-08-31T12:00:00Z"},
  });
  const promos = await dashboard("promoProducts");
  assert.equal(promos.metrics.promoProducts.tile, 1);
  assert.equal(promos.metrics.promoProducts.deltaTile, 1);
  assert.deepEqual(promos.rows.map(p => p.id), [2]);
  const inactive = await dashboard("inactiveProducts");
  assert.equal(inactive.metrics.inactiveProducts.tile, 0);
  assert.equal(inactive.metrics.inactiveProducts.deltaTile, 0);
});

test("without an opening snapshot promotions start at zero with no phantom losses", async () => {
  const { dashboard } = setup({products: [product(1, PROMO)]});
  const result = await dashboard("promoProducts");
  assert.equal(result.metrics.promoProducts.tile, 0);
  assert.equal(result.metrics.promoProducts.deltaTile, 0);
});


test("category trend targets the current month and its historical seasonality", () => {
  const { route } = setup();
  const november = plain(route.categoryCtrMonths("2026-11-02"));
  assert.equal(november.forecastMonth, "2026-11");
  assert.deepEqual(november.currentThree, ["2026-08", "2026-09", "2026-10"]);
  assert.deepEqual(november.seasonalPairs, [2023, 2024, 2025].map(year => ({
    year, previousMonth: `${year}-10`, targetMonth: `${year}-11`,
  })));
  assert.ok(november.queryMonths.includes("2025-11"));
  assert.ok(!november.queryMonths.includes("2025-12"));
  assert.equal(route.categoryCtrMonths("2026-11-30").forecastMonth, "2026-11");
  assert.equal(route.categoryCtrMonths("2026-12-01").forecastMonth, "2026-12");
  const january = plain(route.categoryCtrMonths("2027-01-01"));
  assert.equal(january.forecastMonth, "2027-01");
  assert.deepEqual(january.seasonalPairs[2], {
    year: 2026, previousMonth: "2025-12", targetMonth: "2026-01",
  });
  assert.equal(route.categoryCtrMonths(route.dateInKyiv(new Date("2026-11-30T21:59:59Z"))).forecastMonth, "2026-11");
  assert.equal(route.categoryCtrMonths(route.dateInKyiv(new Date("2026-11-30T22:00:00Z"))).forecastMonth, "2026-12");
});
