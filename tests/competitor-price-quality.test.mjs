import test from "node:test";
import assert from "node:assert/strict";

import {
  brandsMatch,
  failedRunIssue,
  isSiteBlockStatus,
  isOutOfStockStatus,
  matchConfidence,
  priceForSnapshot,
  snapshotQualityIssue,
} from "../scripts/lib/competitor-price-quality.mjs";

test("out-of-stock offers produce a blank current price", () => {
  assert.equal(priceForSnapshot(2094.75, "Немає в наявності"), null);
  assert.equal(priceForSnapshot(2094.75, "OutOfStock"), null);
});

test("a missing public price is not classified as out of stock", () => {
  assert.equal(isOutOfStockStatus("Ціна відсутня"), false);
  assert.equal(isOutOfStockStatus("Немає в наявності"), true);
});

test("snapshot quality guard blocks mass out-of-stock spikes", () => {
  const previous = Array.from({ length: 100 }, (_, i) => ({ status: i < 10 ? "OutOfStock" : "InStock" }));
  const anomalous = Array.from({ length: 100 }, (_, i) => ({ status: i < 45 ? "OutOfStock" : "InStock" }));
  const normal = Array.from({ length: 100 }, (_, i) => ({ status: i < 20 ? "OutOfStock" : "InStock" }));

  assert.match(snapshotQualityIssue(previous, anomalous), /out_of_stock spike/);
  assert.equal(snapshotQualityIssue(previous, normal), null);
});

test("only an explicit in-stock status keeps the current price", () => {
  assert.equal(priceForSnapshot(2205, "В наявності"), 2205);
  assert.equal(priceForSnapshot(2205, "unknown"), null);
});

test("missing or conflicting brands quarantine a match", () => {
  assert.equal(matchConfidence("Valeso", null), "partial");
  assert.equal(matchConfidence("Valeso", "Wezer"), "rejected");
  assert.equal(matchConfidence("Grohe AG", "Grohe"), "exact");
  assert.equal(matchConfidence("Grohe AG", null, "exact", "https://shop.test/grohe-tempesta-26162003"), "exact");
  assert.equal(matchConfidence("Valeso", null, "exact", "https://shop.test/wezer-7850-08"), "partial");
  assert.equal(brandsMatch("Valeso", "Wezer"), false);
});

test("legal company suffixes do not create false brand mismatches", () => {
  assert.equal(brandsMatch("Geberit International Sales AG", "Geberit"), true);
  assert.equal(brandsMatch("Hansgrohe SE", "Hansgrohe"), true);
  assert.equal(brandsMatch("Kludi Armaturen Sp. z o.o.", "Kludi"), true);
  assert.equal(brandsMatch("Rubinetteria Paffoni S.p.A.", "Paffoni"), true);
  assert.equal(brandsMatch("Villeroy & Boch", "Villeroy Boch"), true);
});

test("Grohe and Hansgrohe remain distinct brands", () => {
  assert.equal(brandsMatch("Grohe AG", "Hansgrohe"), false);
  assert.equal(brandsMatch("Hansgrohe SE", "Grohe"), false);
});

test("a pass where most pages failed to load is not a publishable snapshot", () => {
  const blocked = [
    ...Array.from({ length: 1190 }, () => ({ price: null, status: "error:http_403" })),
    ...Array.from({ length: 170 }, () => ({ price: null, status: "error:fetch failed" })),
  ];
  assert.match(failedRunIssue(blocked), /fetch failures: 1360\/1360 \(100%\), mostly http_403/);

  const normal = [
    ...Array.from({ length: 1317 }, () => ({ price: 100, status: "Є в наявності" })),
    ...Array.from({ length: 39 }, () => ({ price: null, status: "Немає в наявності" })),
    ...Array.from({ length: 3 }, () => ({ price: null, status: "error:http_404" })),
  ];
  assert.equal(failedRunIssue(normal), null);
  assert.equal(failedRunIssue(blocked.slice(0, 5)), null);
});

test("only refusals of the whole computer count as a site block", () => {
  assert.equal(isSiteBlockStatus("http_403"), true);
  assert.equal(isSiteBlockStatus("error:http_429"), true);
  assert.equal(isSiteBlockStatus("error:http_404"), false);
  assert.equal(isSiteBlockStatus("error:fetch failed"), false);
});
