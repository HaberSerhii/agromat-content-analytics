import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sourceLoader } from './helpers/load-source.mjs';
import * as scriptRule from '../scripts/lib/ga4-test-traffic.mjs';
import { cpoCubeSql } from '../scripts/lib/cpo-query.mjs';
import { searchBehaviorSql } from '../scripts/lib/search-behavior.mjs';

const appRule = sourceLoader()('@/lib/ga4-test-traffic');

test('the app and the cron scripts leave out the same test traffic', () => {
  assert.deepEqual([...appRule.GA4_TEST_HOSTNAMES], scriptRule.GA4_TEST_HOSTNAMES);
  assert.deepEqual([...appRule.GA4_TEST_SOURCES], scriptRule.GA4_TEST_SOURCES);
  assert.equal(appRule.ga4RealTrafficSql, scriptRule.ga4RealTrafficSql);
  assert.match(appRule.ga4RealTrafficSql, /hostname, ''\) NOT IN \('shop-stage\.agromat\.ua'\)/);
  assert.match(appRule.ga4RealTrafficSql, /NOT IN \('tagassistant\.google\.com'\)/);
});

test('every GA4 export query applies the test-traffic rule', () => {
  for (const sql of [cpoCubeSql('p', 'd'), cpoCubeSql('p', 'd', true), searchBehaviorSql('p', 'd')])
    assert.ok(sql.includes(scriptRule.ga4RealTrafficSql));
  // Each of these files reads events_* and must not do so without the rule.
  for (const [file, queries] of [
    ['src/lib/promotion-product-metrics.ts', 1],
    ['src/lib/search-analytics.ts', 1],
    ['src/lib/sales-web-metrics.ts', 2],
    ['src/lib/product-overview-period.ts', 1],
  ]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(source.split('AND ${ga4RealTrafficSql}').length - 1, queries, file);
  }
  for (const [file, queries] of [
    ['src/lib/product-overview-period.ts', 1],
    ['src/lib/content-review-metrics.ts', 1],
    ['src/app/api/products/dashboard-v2/route.ts', 3],
  ]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(source.split('AND ${ga4RealProductEventsSql}').length - 1, queries, file);
  }
});

test('GA4 Data API reports filter out the staging host and Tag Assistant', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(appRule.ga4RealTrafficApiFilters)), [
    { notExpression: { filter: { fieldName: 'hostName', inListFilter: { values: ['shop-stage.agromat.ua'] } } } },
    { notExpression: { filter: { fieldName: 'sessionSource', inListFilter: { values: ['tagassistant.google.com'] } } } },
  ]);
  assert.match(fs.readFileSync('src/lib/ga4-marketing.ts', 'utf8'), /dimensionFilter: \{ andGroup: \{ expressions: ga4RealTrafficApiFilters \} \}/);
  assert.match(fs.readFileSync('src/lib/ga4-order-transactions.ts', 'utf8'), /value: "purchase"\}\}\}, \.\.\.ga4RealTrafficApiFilters\]/);
});
