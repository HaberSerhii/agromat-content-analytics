import test from "node:test";
import assert from "node:assert/strict";

import {
  isMissingReviewStatusColumn,
  reviewedConfidence,
  selectUrlOverridePage,
} from "../scripts/lib/url-override-review.mjs";

function fakeDb(respond) {
  const calls = [];
  return {
    calls,
    from() {
      const query = {
        select(columns) { calls.push(columns); query.columns = columns; return query; },
        eq() { return query; },
        order() { return query; },
        range() { return Promise.resolve(respond(query.columns)); },
      };
      return query;
    },
  };
}

test("a pending match is never stored as an exact observation", () => {
  assert.equal(reviewedConfidence("exact", true), "partial");
  assert.equal(reviewedConfidence("exact", false), "exact");
});

test("pending review keeps weaker confidences untouched", () => {
  assert.equal(reviewedConfidence("rejected", true), "rejected");
  assert.equal(reviewedConfidence("partial", true), "partial");
  assert.equal(reviewedConfidence("none", true), "none");
});

test("url overrides report which matches still wait for review", async () => {
  const db = fakeDb(() => ({
    data: [
      { product_id: 1, url: "https://a.test/1", review_status: "approved" },
      { product_id: 2, url: "https://a.test/2", review_status: "pending" },
    ],
    error: null,
  }));
  assert.deepEqual(await selectUrlOverridePage(db, 10, 0, 999), [
    { product_id: 1, url: "https://a.test/1", pending: false },
    { product_id: 2, url: "https://a.test/2", pending: true },
  ]);
});

test("before the migration every url override counts as approved", async () => {
  const db = fakeDb((columns) => columns.includes("review_status")
    ? { data: null, error: { code: "42703", message: "column url_overrides.review_status does not exist" } }
    : { data: [{ product_id: 1, url: "https://a.test/1" }], error: null });
  assert.deepEqual(await selectUrlOverridePage(db, 10, 0, 999), [
    { product_id: 1, url: "https://a.test/1", pending: false },
  ]);
  assert.deepEqual(db.calls, ["product_id, url, review_status", "product_id, url"]);
});

test("other database errors are not mistaken for a missing column", async () => {
  assert.equal(isMissingReviewStatusColumn({ code: "57014", message: "statement timeout" }), false);
  const db = fakeDb(() => ({ data: null, error: { code: "57014", message: "statement timeout" } }));
  await assert.rejects(() => selectUrlOverridePage(db, 10, 0, 999), /statement timeout/);
});
