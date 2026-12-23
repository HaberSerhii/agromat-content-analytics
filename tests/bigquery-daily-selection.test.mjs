import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { sourceLoader } from "./helpers/load-source.mjs";

const plain = value => JSON.parse(JSON.stringify(value));
const refs = Array.from({ length: 100 }, (_, index) => index + 1);

// Real disk cache in a temporary folder, a settable clock and a fake BigQuery.
async function setup(t, query = () => []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agromat-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = { now: Date.parse("2026-12-22T22:04:00Z"), queries: [] };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [state.now])); }
    static now() { return state.now; }
  }
  const open = () => sourceLoader({
    globals: { Date: Clock, console: { ...console, error() {} }, process: { env: { BIGQUERY_RESULT_CACHE_DIR: directory }, pid: process.pid, cwd: () => process.cwd() } },
    mocks: {
      "@google-cloud/bigquery": { BigQuery: class { async query(options) { state.queries.push(options); return [query(state)]; } } },
      "@/lib/product-content-history": { readProductContentHistory: async () => ({ scores: new Map(), error: "" }) },
    },
  });
  return { state, open, at: iso => { state.now = Date.parse(iso); } };
}

test("a few products in or out keep the day's result, a different selection is read again", async t => {
  const { open, at } = await setup(t);
  let calls = 0;
  const read = (list, key = "day") => open()("@/lib/bigquery-result-cache").readDailySelection({
    namespace: "test", key, refs: list, isComplete: () => true, load: async () => ({ call: ++calls }) });
  assert.equal((await read(refs)).call, 1);
  at("2026-12-23T14:04:00Z");
  assert.equal((await read([...refs.slice(2), 500, 501])).call, 1);
  assert.equal((await read(refs.slice(0, 80))).call, 2);
  assert.equal((await read(refs.slice(0, 80), "next day")).call, 3);
});

test("a result without yesterday is read again from 11:00 Kyiv every two hours until complete", async t => {
  const { open, at } = await setup(t);
  let calls = 0, ready = false;
  const read = () => open()("@/lib/bigquery-result-cache").readDailySelection({
    namespace: "test", key: "day", refs, isComplete: value => value.ready, load: async () => { calls++; return { ready }; } });
  const steps = [["2026-12-22T22:04:00Z", 1], ["2026-12-23T07:04:00Z", 1], ["2026-12-23T09:04:00Z", 2], ["2026-12-23T10:04:00Z", 2]];
  for (const [time, expected] of steps) { at(time); await read(); assert.equal(calls, expected, time); }
  ready = true;
  at("2026-12-23T11:04:00Z"); await read(); assert.equal(calls, 3);
  at("2026-12-23T19:04:00Z"); await read(); assert.equal(calls, 3);
});

test("a failed refresh keeps the saved result, a failed first read is reported", async t => {
  const { open, at } = await setup(t);
  let fail = true;
  const read = () => open()("@/lib/bigquery-result-cache").readDailySelection({
    namespace: "test", key: "day", refs, isComplete: () => false, load: async () => { if (fail) throw Error("offline"); return "saved"; } });
  await assert.rejects(read(), /offline/);
  fail = false; assert.equal(await read(), "saved");
  fail = true; at("2026-12-23T12:04:00Z"); assert.equal(await read(), "saved");
});

test("concurrent readers share one job", async t => {
  const { open } = await setup(t);
  const cache = open()("@/lib/bigquery-result-cache");
  let calls = 0;
  await Promise.all(Array.from({ length: 5 }, () => cache.readDailySelection({
    namespace: "test", key: "day", refs, isComplete: () => true, load: async () => ++calls })));
  assert.equal(calls, 1);
});

test("hourly prewarm of both reports reads GA4 at night and once more when yesterday arrives", async t => {
  const arrived = state => state.now >= Date.parse("2026-12-23T08:30:00Z");
  const { state, open, at } = await setup(t, current => {
    const day = arrived(current) ? "2026-12-22" : "2026-12-21";
    return [{ date: { value: day }, available_through: { value: day }, impressions: 10, views: 5, carts: 1, pdp_users: 4, cart_users: 1 }];
  });
  for (const [index, hour] of ["2026-12-22T22", "2026-12-23T03", ...Array.from({ length: 13 }, (_, i) => `2026-12-23T${String(i + 7).padStart(2, "0")}`)].entries()) {
    at(`${hour}:04:00Z`);
    const list = [...refs.slice(index % 3), 1000 + index].map(goodsRef => ({ code: goodsRef, goodsRef, contentScore: null, firstSeenAt: "" }));
    const load = open();
    const daily = await load("@/lib/product-daily-dynamics").buildProductDailyDynamics("2026-12-23", list, list, "`p.d.items`", undefined, "same filters");
    const overview = await load("@/lib/product-overview-period").buildOverviewPeriod(list, "2026-12-01", "2026-12-23", "`p.d.items`", null, true, "same filters");
    assert.equal(daily.points[21].impressions, arrived(state) ? 10 : null);
    assert.equal(overview.current[21].atc, arrived(state) ? 25 : null);
  }
  assert.equal(state.queries.length, 4);
});

test("other filters and closed periods: separate results, no waiting for yesterday", async t => {
  const { state, open, at } = await setup(t);
  const list = refs.map(goodsRef => ({ code: goodsRef, goodsRef, contentScore: null, firstSeenAt: "" }));
  const read = async filters => { await open()("@/lib/product-overview-period").buildOverviewPeriod(list, "2026-11-01", "2026-11-30", "`p.d.items`", null, true, filters); };
  at("2026-12-23T07:04:00Z"); await read("a"); await read("b");
  at("2026-12-23T15:04:00Z"); await read("a");
  assert.equal(state.queries.length, 2);
  const { awaitsYesterday } = open()("@/lib/product-daily-dynamics");
  assert.deepEqual(plain([["2026-12-01", "2026-12-23"], ["2026-12-23", "2026-12-23"], ["2026-11-01", "2026-11-30"]].map(range => awaitsYesterday("2026-12-23", ...range))), [true, false, false]);
});

test("the selection key ignores paging and sorting but keeps every product filter", async () => {
  const name = "@/app/api/products/dashboard-v2/route";
  const { selectionKey, normalizeFilters } = sourceLoader({
    append: { [name]: "\nexport { selectionKey, normalizeFilters };" },
    mocks: { "@/lib/products-store": {}, "@/lib/content-reviews-store": {}, "@/lib/new-product-assignments-store": {}, "@google-cloud/bigquery": {} },
  })(name);
  const key = extra => selectionKey(normalizeFilters({ view: "products", statusId: 5, ...extra }));
  for (const same of [{ page: 3 }, { limit: 50 }, { productSortDirection: "asc" }, { dailyMonth: "2026-11" }]) assert.equal(key(same), key({}), JSON.stringify(same));
  for (const other of [{ search: "x" }, { brandId: 1 }, { categoryId: 1 }, { statusId: 3 }, { processingStatus: "processed" }, { minPrice: 1 }, { maxStock: 1 }, { priceType: "promo" }, { bulkIds: [1] }, { promotionCodes: [1] }, { productSignal: "lowCtr" }])
    assert.notEqual(key(other), key({}), JSON.stringify(other));
});
