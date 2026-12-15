import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OTHER_TERM, SEARCH_HEADER, mergeSearchRows, searchBehaviorSql, searchPlan, searchRows,
} from '../scripts/lib/search-behavior.mjs';

const base = { today: '2026-12-15', windowDays: 90 };

test('an empty tab starts with yesterday only: no history is backfilled', () => {
  assert.deepEqual(searchPlan({ ...base, newestTableDay: '2026-12-14' }), { windowStart: '2026-09-16', from: '2026-12-14', to: '2026-12-14' });
  assert.equal(searchPlan({ ...base, lastStoredDay: '2026-08-01', newestTableDay: '2026-12-14' }).from, '2026-12-14');
});

test('a daily run reads only yesterday', () => {
  const plan = searchPlan({ ...base, lastStoredDay: '2026-12-13', newestTableDay: '2026-12-14' });
  assert.deepEqual([plan.from, plan.to], ['2026-12-14', '2026-12-14']);
});

test('days missed since the last stored one are read with the newest day', () => {
  assert.equal(searchPlan({ ...base, lastStoredDay: '2026-12-11', newestTableDay: '2026-12-14' }).from, '2026-12-12');
});

test('nothing is read when the sheet already holds the newest exported day', () => {
  assert.equal(searchPlan({ ...base, lastStoredDay: '2026-12-14', newestTableDay: '2026-12-14' }).from, null);
  assert.equal(searchPlan({ ...base, lastStoredDay: '2026-12-13', newestTableDay: '2026-12-13' }).from, null);
  assert.equal(searchPlan({ ...base, lastStoredDay: '2026-12-13' }).from, null);
});

test('merge replaces re-read days, drops days outside the window and leaves no duplicates', () => {
  const plan = { windowStart: '2026-09-16', from: '2026-12-12', to: '2026-12-14' };
  const stored = [
    ['2026-09-15', 'старий', 1, 1], ['2026-12-11', 'ванна', 5, 4], ['2026-12-12', 'ванна', 9, 9], ['', 'junk'],
  ];
  const fresh = [['2026-12-12', OTHER_TERM, 50, 40], ['2026-12-12', 'плитка', 3, 2], ['2026-12-12', 'ванна', 8, 7]];
  assert.deepEqual(mergeSearchRows(stored, fresh, plan), [
    ['2026-12-11', 'ванна', 5, 4], ['2026-12-12', 'ванна', 8, 7], ['2026-12-12', 'плитка', 3, 2], ['2026-12-12', OTHER_TERM, 50, 40],
  ]);
  assert.deepEqual(mergeSearchRows(stored, [], { ...plan, from: null }), [['2026-12-11', 'ванна', 5, 4], ['2026-12-12', 'ванна', 9, 9]]);
});

test('rows carry only the ten aggregate columns', () => {
  const rows = searchRows([{
    date: '2026-12-14', search_term: 'ванна', search_events: 12, search_sessions: 10, sessions_view_item: 6,
    sessions_add_to_cart: 2, sessions_begin_checkout: 1, sessions_purchase: 1, purchase_revenue: 4834.456, avg_engagement_sec: 81.26,
    user_pseudo_id: 'must-not-leak',
  }]);
  assert.deepEqual(rows, [['2026-12-14', 'ванна', 12, 10, 6, 2, 1, 1, 4834.46, 81.3]]);
  assert.equal(rows[0].length, SEARCH_HEADER.length);
});

test('the query returns no identifiers and rejects unsafe table names', () => {
  const sql = searchBehaviorSql('project-1', 'analytics_1');
  const output = sql.slice(sql.lastIndexOf('\nSELECT'));
  assert.doesNotMatch(output, /user_pseudo_id|session_key|ga_session_id|transaction_id|ip/i);
  assert.match(sql, /_TABLE_SUFFIX BETWEEN @fromSuffix AND @toSuffix/);
  assert.throws(() => searchBehaviorSql('p`; DROP', 'd'));
});
