// Traffic that is not customers, left out of every GA4 report: the staging shop
// reports to the production GA4 property, and Tag Assistant sessions are tag
// debugging. scripts/lib/ga4-test-traffic.mjs repeats this for the cron scripts.
export const GA4_TEST_HOSTNAMES = ["shop-stage.agromat.ua"];
export const GA4_TEST_SOURCES = ["tagassistant.google.com"];

const sqlList = (values: string[]) => values.map((value) => `'${value}'`).join(", ");

export const GA4_TEST_HOSTNAMES_SQL = sqlList(GA4_TEST_HOSTNAMES);
export const GA4_TEST_SOURCES_SQL = sqlList(GA4_TEST_SOURCES);

/** WHERE condition for the GA4 export tables (events_*). */
export const ga4RealTrafficSql = `IFNULL(device.web_info.hostname, '') NOT IN (${GA4_TEST_HOSTNAMES_SQL})
    AND LOWER(COALESCE(
      session_traffic_source_last_click.cross_channel_campaign.source,
      session_traffic_source_last_click.manual_campaign.source, ''
    )) NOT IN (${GA4_TEST_SOURCES_SQL})`;

/** WHERE condition for the product events table, which has no hostname column. */
export const ga4RealProductEventsSql = `LOWER(IFNULL(source, '')) NOT IN (${GA4_TEST_SOURCES_SQL})`;

/** Filter expressions for a GA4 Data API report. */
export const ga4RealTrafficApiFilters = [
  { notExpression: { filter: { fieldName: "hostName", inListFilter: { values: GA4_TEST_HOSTNAMES } } } },
  { notExpression: { filter: { fieldName: "sessionSource", inListFilter: { values: GA4_TEST_SOURCES } } } },
];
