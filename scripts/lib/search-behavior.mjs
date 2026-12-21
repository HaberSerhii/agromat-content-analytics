import { ga4RealTrafficSql } from "./ga4-test-traffic.mjs";
// Pure helpers for the "behaviour after search" tab of the search-reports Google Sheet.
// The tab holds aggregates only: no user, session, transaction or network identifiers
// ever leave BigQuery.
import { addDays } from './orders-sheet.mjs';

export const SEARCH_HEADER = [
  'date', 'search_term', 'search_events', 'search_sessions', 'sessions_view_item', 'sessions_add_to_cart',
  'sessions_begin_checkout', 'sessions_purchase', 'purchase_revenue', 'avg_engagement_sec',
];
export const OTHER_TERM = '(інші)';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const suffix = (day) => day.replaceAll('-', '');

/**
 * Chooses which days to read from BigQuery. Scanned bytes are what Google bills, so a
 * run reads only the newest exported day (normally yesterday); earlier days are reused
 * from the sheet, which grows to `windowDays` of history on its own. Nothing is
 * backfilled for an empty tab. Days missed since the last stored one (downtime, or GA4
 * exporting yesterday late) are read together with the newest day. `newestTableDay` is
 * the latest day GA4 has already exported: when the sheet already holds it there is
 * nothing to read, and `from` is null.
 */
export function searchPlan({ today, windowDays, lastStoredDay, newestTableDay }) {
  const yesterday = addDays(today, -1);
  const windowStart = addDays(yesterday, -(windowDays - 1));
  const to = newestTableDay && newestTableDay < yesterday ? newestTableDay : yesterday;
  if (!newestTableDay || (lastStoredDay && lastStoredDay >= to)) return { windowStart, from: null, to };
  const from = lastStoredDay && lastStoredDay >= windowStart ? addDays(lastStoredDay, 1) : to;
  return { windowStart, from, to };
}

/** Keeps stored days inside the window that were not re-read and replaces the rest. */
export function mergeSearchRows(storedRows, freshRows, { windowStart, from, to }) {
  const kept = storedRows.filter((row) => {
    const day = String(row[0]);
    return DAY.test(day) && day >= windowStart && (from === null || day < from);
  });
  const rows = [...kept, ...freshRows.filter((row) => from !== null && row[0] >= from && row[0] <= to)];
  const isOther = (row) => (row[1] === OTHER_TERM ? 1 : 0);
  return rows.sort((a, b) => (
    (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    || isOther(a) - isOther(b)
    || Number(b[3]) - Number(a[3])
    || String(a[1]).localeCompare(String(b[1]))
  ));
}

const round = (value, digits) => {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
};

export function searchRows(queryRows) {
  return queryRows.map((row) => [
    String(row.date?.value || row.date),
    String(row.search_term),
    Number(row.search_events) || 0,
    Number(row.search_sessions) || 0,
    Number(row.sessions_view_item) || 0,
    Number(row.sessions_add_to_cart) || 0,
    Number(row.sessions_begin_checkout) || 0,
    Number(row.sessions_purchase) || 0,
    round(row.purchase_revenue, 2),
    round(row.avg_engagement_sec, 1),
  ]);
}

/**
 * One row per (day, search term). A session is user_pseudo_id + ga_session_id; funnel
 * steps count only when they happen after the session's first search for that term.
 * Only the columns named here are scanned, and only for the requested daily tables.
 */
export function searchBehaviorSql(project, dataset) {
  if (![project, dataset].every((value) => /^[a-zA-Z0-9_-]+$/.test(value))) throw new Error('Invalid BigQuery identifier');
  return `
WITH events AS (
  SELECT
    event_date,
    event_timestamp,
    event_name,
    CONCAT(user_pseudo_id, '/', CAST((SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id') AS STRING)) AS session_key,
    IF(event_name IN ('view_search_result', 'view_search_results'),
      NULLIF(LOWER(TRIM((SELECT COALESCE(value.string_value, CAST(value.int_value AS STRING)) FROM UNNEST(event_params) WHERE key = 'search_term'))), ''),
      NULL) AS search_term,
    (SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'engagement_time_msec') AS engagement_msec,
    IF(event_name = 'purchase', COALESCE(ecommerce.purchase_revenue, 0), 0) AS revenue,
    IF(event_name = 'purchase', ecommerce.transaction_id, NULL) AS transaction_id
  FROM \`${project}.${dataset}.events_*\`
  WHERE _TABLE_SUFFIX BETWEEN @fromSuffix AND @toSuffix
    AND user_pseudo_id IS NOT NULL
    AND ${ga4RealTrafficSql}
),
searches AS (
  SELECT event_date, session_key, search_term, COUNT(*) AS search_events, MIN(event_timestamp) AS first_search_at
  FROM events
  WHERE search_term IS NOT NULL AND session_key IS NOT NULL
  GROUP BY event_date, session_key, search_term
),
engagement AS (
  SELECT session_key, SUM(COALESCE(engagement_msec, 0)) AS engagement_msec
  FROM events
  WHERE session_key IN (SELECT session_key FROM searches)
  GROUP BY session_key
),
funnel AS (
  SELECT session_key, event_name, event_timestamp, revenue
  FROM events
  WHERE event_name IN ('view_item', 'add_to_cart', 'begin_checkout', 'purchase')
    AND session_key IN (SELECT session_key FROM searches)
  -- A purchase event sent twice must not double the revenue.
  QUALIFY event_name != 'purchase' OR ROW_NUMBER() OVER (
    PARTITION BY session_key, COALESCE(NULLIF(transaction_id, ''), CAST(event_timestamp AS STRING)) ORDER BY event_timestamp
  ) = 1
),
per_session AS (
  SELECT
    s.event_date, s.search_term, s.session_key, s.search_events,
    COALESCE(LOGICAL_OR(f.event_name = 'view_item'), FALSE) AS has_view_item,
    COALESCE(LOGICAL_OR(f.event_name = 'add_to_cart'), FALSE) AS has_add_to_cart,
    COALESCE(LOGICAL_OR(f.event_name = 'begin_checkout'), FALSE) AS has_begin_checkout,
    COALESCE(LOGICAL_OR(f.event_name = 'purchase'), FALSE) AS has_purchase,
    COALESCE(SUM(IF(f.event_name = 'purchase', f.revenue, 0)), 0) AS revenue
  FROM searches AS s
  LEFT JOIN funnel AS f ON f.session_key = s.session_key AND f.event_timestamp > s.first_search_at
  GROUP BY s.event_date, s.search_term, s.session_key, s.search_events
),
daily AS (
  SELECT
    p.event_date, p.search_term,
    SUM(p.search_events) AS search_events,
    COUNT(*) AS search_sessions,
    COUNTIF(p.has_view_item) AS sessions_view_item,
    COUNTIF(p.has_add_to_cart) AS sessions_add_to_cart,
    COUNTIF(p.has_begin_checkout) AS sessions_begin_checkout,
    COUNTIF(p.has_purchase) AS sessions_purchase,
    SUM(p.revenue) AS purchase_revenue,
    SUM(e.engagement_msec) AS engagement_msec
  FROM per_session AS p
  JOIN engagement AS e USING (session_key)
  GROUP BY p.event_date, p.search_term
),
ranked AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY event_date ORDER BY search_sessions DESC, search_events DESC, search_term) AS day_rank
  FROM daily
)
SELECT
  FORMAT_DATE('%Y-%m-%d', PARSE_DATE('%Y%m%d', event_date)) AS date,
  IF(day_rank <= @top, search_term, @other) AS search_term,
  SUM(search_events) AS search_events,
  SUM(search_sessions) AS search_sessions,
  SUM(sessions_view_item) AS sessions_view_item,
  SUM(sessions_add_to_cart) AS sessions_add_to_cart,
  SUM(sessions_begin_checkout) AS sessions_begin_checkout,
  SUM(sessions_purchase) AS sessions_purchase,
  SUM(purchase_revenue) AS purchase_revenue,
  SAFE_DIVIDE(SUM(engagement_msec), SUM(search_sessions)) / 1000 AS avg_engagement_sec
FROM ranked
GROUP BY 1, 2
`;
}
