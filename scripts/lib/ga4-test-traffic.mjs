// Same rule as src/lib/ga4-test-traffic.ts, for the cron scripts: the staging
// shop and Tag Assistant sessions are left out of every GA4 report.
// tests/ga4-test-traffic.test.mjs keeps the two files identical.
export const GA4_TEST_HOSTNAMES = ["shop-stage.agromat.ua"];
export const GA4_TEST_SOURCES = ["tagassistant.google.com"];

const sqlList = (values) => values.map((value) => `'${value}'`).join(", ");

/** WHERE condition for the GA4 export tables (events_*). */
export const ga4RealTrafficSql = `IFNULL(device.web_info.hostname, '') NOT IN (${sqlList(GA4_TEST_HOSTNAMES)})
    AND LOWER(COALESCE(
      session_traffic_source_last_click.cross_channel_campaign.source,
      session_traffic_source_last_click.manual_campaign.source, ''
    )) NOT IN (${sqlList(GA4_TEST_SOURCES)})`;
