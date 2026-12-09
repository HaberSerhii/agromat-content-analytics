import assert from "node:assert/strict";
import test from "node:test";

import { progressLine, shouldReport } from "../scripts/lib/terminal-progress.mjs";

test("progress line shows position, percent and priced counts", () => {
  assert.equal(progressLine(320, 638, 301), "  [320/638 · 50%] з ціною: 301 · без ціни: 19");
  assert.equal(progressLine(10, 20, 4, "помилок: 2"), "  [10/20 · 50%] з ціною: 4 · без ціни: 6 · помилок: 2");
  assert.equal(progressLine(0, 0, 0), "  [0/0 · 100%] з ціною: 0 · без ціни: 0");
});

test("progress is reported every tenth product and on the last one", () => {
  assert.equal(shouldReport(0, 25), false);
  assert.equal(shouldReport(9, 25), false);
  assert.equal(shouldReport(10, 25), true);
  assert.equal(shouldReport(25, 25), true);
});
