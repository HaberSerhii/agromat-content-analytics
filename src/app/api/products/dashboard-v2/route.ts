import { ga4RealProductEventsSql } from "@/lib/ga4-test-traffic";
import { contentScoreChange, readProductContentHistory } from "@/lib/product-content-history";
import { buildProductDailyDynamics, type DailyProductPoint } from "@/lib/product-daily-dynamics";
import { buildOverviewPeriod } from "@/lib/product-overview-period";
import { runDashboardWork } from "@/lib/dashboard-work";
import { isActivatedInRange } from "@/lib/product-overview-drilldown";
import { normalizePromotionCodes } from "@/lib/promotion-product-selection";
import { isInactiveProduct, readInactiveTracking } from "@/lib/product-inactive-tracking";
import { hasPromoPrice, promoDiscountPct } from "@/lib/product-promo-price";
import { compareProductAnalysisRows, normalizeProductSortKey, type ProductSortKey } from "@/lib/product-analysis-sort";
import {
  buildOverviewCohorts,
  normalizeOverviewSelection,
  overviewMetric,
  overviewSegmentOf,
  OVERVIEW_SEGMENTS,
  type OverviewSegment,
  selectOverviewRows,
  type OverviewCohorts,
  type OverviewSelection,
} from "@/lib/product-overview-drilldown";
import { getServerResult } from "@/lib/server-result-cache";
import { BigQuery } from "@google-cloud/bigquery";
import { NextResponse } from "next/server";
import { readThroughBigQueryCache } from "@/lib/bigquery-result-cache";
import { listContentProductReviews } from "@/lib/content-reviews-store";
import {
  CONTENT_REVIEW_MANAGERS,
  type ContentReviewManager,
} from "@/lib/content-review-types";
import { listAssignedNewProductCodes } from "@/lib/new-product-assignments-store";
import {
  isHiddenNewProductDate,
  NEW_PRODUCT_TRACKING_START,
} from "@/lib/new-product-types";
import {
  listSnapshotDates,
  readAllLite,
  readDailySnapshot,
  readLiteSyncedAt,
  readProductAttributeIndex,
  readRequiredAttrs,
  readSyncState,
  type ProductLite,
  type RequiredAttrsConfig,
} from "@/lib/products-store";

export const dynamic = "force-dynamic";

type DashboardFilters = {
  dailyMonth?: string;
  overviewFrom?: string;
  overviewTo?: string;
  overviewSelection?: OverviewSelection | null;
  includeAnalytics?: boolean;
  view?: "overview" | "new" | "categories" | "products";
  page?: number;
  limit?: number;
  exportAll?: boolean;
  search?: string;
  bulkIds?: number[];
  promotionCodes?: number[] | null;
  categoryId?: number | null;
  brandId?: number | null;
  statusId?: number | null;
  processingStatus?:
    | "all"
    | "processed"
    | "unprocessed"
    | ContentReviewManager;
  minPrice?: number | null;
  maxPrice?: number | null;
  priceType?: "all" | "promo" | "regular";
  minStock?: number | null;
  maxStock?: number | null;
  productSortKey?: ProductSortKey | null;
  productSortDirection?: "asc" | "desc";
  productSignal?:
    | "highImpressions"
    | "lowCtr"
    | "lowAtc"
    | "poorContent"
    | null;
};

type MonthlyCtrRow = {
  month: string | { value?: string } | null;
  goods_ref: number | string | null;
  item_category3: string | null;
  impressions: number | string | null;
  clicks: number | string | null;
  product_views: number | string | null;
  add_to_cart: number | string | null;
};

type CtrRow = {
  period: "current" | "previous";
  goods_ref: number | string | null;
  impressions: number | string | null;
  clicks: number | string | null;
};

type ProductPerformanceRow = {
  goods_ref: number | string | null;
  impressions: number | string | null;
  clicks: number | string | null;
  product_views: number | string | null;
  add_to_cart: number | string | null;
};

type MonthlyCtrDataset = {
  rows: MonthlyCtrRow[];
  available: boolean;
  error?: string;
};

type ProductPerformanceDataset = {
  rows: ProductPerformanceRow[];
  available: boolean;
  error?: string;
};

type ProductMetric = {
  impressions: number;
  clicks: number;
  productViews: number;
  addToCart: number;
};

type ProductAnalysisRow = ProductLite & {
  missingRequiredAttrsCount: number;
  missingRequiredAttrs: string[];
  requiredAttrsConfigured: boolean;
  impressions: number;
  pdpViews: number;
  ctr: number | null;
  atc: number | null;
  contentScore: number | null;
  photoScore: number;
  attributeScore: number | null;
  reviewScore: number;
  categoryP75Impressions: number;
  categoryMedianCtr: number;
  categoryMedianAtc: number;
  categoryMedianContent: number | null;
};

type ProductAnalysisDataset = {
  rows: ProductAnalysisRow[];
  monthlyByRef: Map<string, ProductMetric>;
  available: boolean;
  error: string;
  contentAvailable: boolean;
};

const CHART_COLORS = [
  "#118dff",
  "#4a6ee0",
  "#6d5bd0",
  "#16a085",
  "#f39c4a",
  "#e05c68",
  "#38a3a5",
  "#78909c",
  "#9b59b6",
  "#2d98da",
];
const CTR_MIN_IMPRESSIONS = 20;
const CATEGORY_FORECAST_MIN_IMPRESSIONS = 200;
const CATEGORY_FORECAST_MIN_ATC = 10;
const CTR_CACHE_TTL_MS = 15 * 60_000;
// Product analytics use a fixed daily BigQuery snapshot. Catalog changes are
// still checked through syncedAt, requiredAttrs and attributeIndex identity.
const PRODUCT_ANALYSIS_CACHE_TTL_MS = 24 * 60 * 60_000;
const PRODUCT_RESPONSE_STALE_MS = 20 * 60_000;
const BIGQUERY_FAILURE_CACHE_TTL_MS = 60_000;

let ctrCache: { key: string; expiresAt: number; value: CtrSummary } | null =
  null;
let monthlyCtrCache: {
  key: string;
  expiresAt: number;
  rows: MonthlyCtrRow[];
  available: boolean;
  error?: string;
} | null = null;
let productPerformanceCache: {
  key: string;
  expiresAt: number;
  rows: ProductPerformanceRow[];
  available: boolean;
  error?: string;
} | null = null;
let productAnalysisCache: {
  attributeIndex: Map<number, { id: number; name: string }[]>;
  key: string;
  expiresAt: number;
  value: ProductAnalysisDataset;
} | null = null;

type CtrSummary = {
  segments?: Partial<Record<OverviewSegment, { ctr: number | null; change: number | null; improved: number; declined: number }>>;
  cohorts: OverviewCohorts;
  available: boolean;
  benchmark: number | null;
  tile: number | null;
  sanitary: number | null;
  changeTile: number | null;
  changeSanitary: number | null;
  scoreTile: number;
  scoreSanitary: number;
  improvedTile: number;
  improvedSanitary: number;
  declinedTile: number;
  declinedSanitary: number;
  error?: string;
};

function dateInKyiv(date = new Date()): string {
  return date.toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
}

function monthRanges(today: string) {
  const [year, month, day] = today.split("-").map(Number);
  const currentFrom = `${year}-${String(month).padStart(2, "0")}-01`;
  const previousMonthDate = new Date(Date.UTC(year, month - 2, 1));
  const previousYear = previousMonthDate.getUTCFullYear();
  const previousMonth = previousMonthDate.getUTCMonth() + 1;
  const previousLastDay = new Date(Date.UTC(year, month - 1, 0)).getUTCDate();
  const previousFrom = `${previousYear}-${String(previousMonth).padStart(2, "0")}-01`;
  const previousTo = `${previousYear}-${String(previousMonth).padStart(2, "0")}-${String(Math.min(day, previousLastDay)).padStart(2, "0")}`;
  return { currentFrom, currentTo: today, previousFrom, previousTo };
}

const isInactive = isInactiveProduct;

function inDateRange(
  value: string | null | undefined,
  from: string,
  to: string,
) {
  if (!value) return false;
  const date = value.slice(0, 10);
  return date >= from && date <= to;
}

function scalar(value: number | string | null): number {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function monthScalar(value: MonthlyCtrRow["month"]): string {
  if (typeof value === "string") return value;
  return value?.value || "";
}

function monthKey(year: number, monthIndex: number) {
  const date = new Date(Date.UTC(year, monthIndex, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function lastDayOfMonth(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
}

function productEventsTable() {
  const project = (
    process.env.BIGQUERY_PROJECT_ID || "maximal-furnace-385413"
  ).replace(/`/g, "");
  const dataset = (
    process.env.BIGQUERY_DATASET_ID || "analytics_321347682"
  ).replace(/`/g, "");
  const table = (
    process.env.BIGQUERY_PRODUCT_EVENTS_TABLE || "items_detailed_events"
  ).replace(/`/g, "");
  return `\`${project}.${dataset}.${table}\``;
}

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values: number[], ratio: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)
  ];
}

function categoryCtrMonths(today: string) {
  const [year, month] = today.split("-").map(Number);
  const currentMonthIndex = month - 1;
  const currentThree = [-3, -2, -1].map((offset) =>
    monthKey(year, currentMonthIndex + offset),
  );
  const lastYear = [-3, -2, -1, 0].map((offset) =>
    monthKey(year - 1, currentMonthIndex + offset),
  );
  // Target the current Kyiv calendar month; recent signals use complete months.
  const forecastDate = new Date(Date.UTC(year, currentMonthIndex, 1));
  const forecastYear = forecastDate.getUTCFullYear();
  const forecastMonthIndex = forecastDate.getUTCMonth();
  const seasonalPairs = [-3, -2, -1].map((yearOffset) => {
    const targetYear = forecastYear + yearOffset;
    return {
      year: targetYear,
      previousMonth: monthKey(targetYear, forecastMonthIndex - 1),
      targetMonth: monthKey(targetYear, forecastMonthIndex),
    };
  });
  const queryMonths = [
    ...new Set([
      ...currentThree,
      ...lastYear,
      ...seasonalPairs.flatMap((pair) => [
        pair.previousMonth,
        pair.targetMonth,
      ]),
    ]),
  ].sort();
  return {
    currentThree,
    lastYear,
    forecastMonth: monthKey(forecastYear, forecastMonthIndex),
    seasonalPairs,
    queryMonths,
  };
}

function monthlyCtrSql(months: string[]) {
  const dateFilter = months
    .map(
      (month) =>
        `(event_date BETWEEN DATE '${month}-01' AND DATE '${lastDayOfMonth(month)}')`,
    )
    .join("\n      OR ");
  return `
WITH item_events AS (
  SELECT
    FORMAT_DATE('%Y-%m', event_date) AS month,
    event_name,
    SAFE_CAST(NULLIF(TRIM(item_id), '') AS INT64) AS goods_ref,
    NULLIF(TRIM(item_category3), '') AS item_category3
  FROM ${productEventsTable()}
  WHERE (
      ${dateFilter}
    )
    AND event_name IN ('view_item_list', 'view_item', 'add_to_cart')
    AND ${ga4RealProductEventsSql}
)
SELECT
  month,
  goods_ref,
  item_category3,
  COUNTIF(event_name = 'view_item_list') AS impressions,
  COUNTIF(event_name = 'view_item') AS clicks,
  COUNTIF(event_name = 'view_item') AS product_views,
  COUNTIF(event_name = 'add_to_cart') AS add_to_cart
FROM item_events
WHERE goods_ref IS NOT NULL
GROUP BY month, goods_ref, item_category3
`;
}

async function readMonthlyCtr(today: string): Promise<MonthlyCtrDataset> {
  const months = categoryCtrMonths(today);
  const key = months.queryMonths.join(":");
  if (
    monthlyCtrCache &&
    monthlyCtrCache.key === key &&
    monthlyCtrCache.expiresAt > Date.now()
  ) {
    return {
      rows: monthlyCtrCache.rows,
      available: monthlyCtrCache.available,
      error: monthlyCtrCache.error,
    };
  }
  try {
    const rows = await readThroughBigQueryCache<MonthlyCtrRow[]>({
      namespace: "product-dashboard-monthly",
      key: `v2-no-test-traffic:${today}:${productEventsTable()}:${key}`,
      load: async () => {
        const bigQuery = new BigQuery({
          projectId:
            process.env.BIGQUERY_PROJECT_ID || "maximal-furnace-385413",
        });
        const [rawRows] = await bigQuery.query({
          query: monthlyCtrSql(months.queryMonths),
          location: "EU",
          maximumBytesBilled: "50000000000",
        });
        return rawRows as MonthlyCtrRow[];
      },
    });
    monthlyCtrCache = {
      key,
      expiresAt: Date.now() + CTR_CACHE_TTL_MS,
      rows,
      available: rows.length > 0,
    };
    return { rows, available: rows.length > 0 };
  } catch (error) {
    const failed = {
      rows: [],
      available: false,
      error:
        error instanceof Error ? error.message : "BigQuery monthly CTR failed",
    };
    monthlyCtrCache = {
      key,
      expiresAt: Date.now() + BIGQUERY_FAILURE_CACHE_TTL_MS,
      ...failed,
    };
    return failed;
  }
}

function rollingThirtyDays(today: string) {
  const end = new Date(`${today}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 29);
  return {
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10),
  };
}

function productPerformanceSql() {
  return `
WITH item_events AS (
  SELECT
    event_name,
    SAFE_CAST(NULLIF(TRIM(item_id), '') AS INT64) AS goods_ref
  FROM ${productEventsTable()}
  WHERE event_date BETWEEN PARSE_DATE('%Y%m%d', @dateFrom)
      AND PARSE_DATE('%Y%m%d', @dateTo)
    AND event_name IN ('view_item_list', 'view_item', 'add_to_cart')
    AND ${ga4RealProductEventsSql}
)
SELECT
  goods_ref,
  COUNTIF(event_name = 'view_item_list') AS impressions,
  COUNTIF(event_name = 'view_item') AS clicks,
  COUNTIF(event_name = 'view_item') AS product_views,
  COUNTIF(event_name = 'add_to_cart') AS add_to_cart
FROM item_events
WHERE goods_ref IS NOT NULL
GROUP BY goods_ref
`;
}

async function readProductPerformance(
  today: string,
): Promise<ProductPerformanceDataset> {
  const range = rollingThirtyDays(today);
  const key = `${range.from}:${range.to}`;
  if (
    productPerformanceCache &&
    productPerformanceCache.key === key &&
    productPerformanceCache.expiresAt > Date.now()
  ) {
    return {
      rows: productPerformanceCache.rows,
      available: productPerformanceCache.available,
      error: productPerformanceCache.error,
    };
  }
  try {
    const rows = await readThroughBigQueryCache<ProductPerformanceRow[]>({
      namespace: "product-dashboard-performance",
      key: `v2-no-test-traffic:${today}:${productEventsTable()}:${key}`,
      load: async () => {
        const bigQuery = new BigQuery({
          projectId:
            process.env.BIGQUERY_PROJECT_ID || "maximal-furnace-385413",
        });
        const [rawRows] = await bigQuery.query({
          query: productPerformanceSql(),
          params: {
            dateFrom: range.from.replaceAll("-", ""),
            dateTo: range.to.replaceAll("-", ""),
          },
          location: "EU",
          maximumBytesBilled: "50000000000",
        });
        return rawRows as ProductPerformanceRow[];
      },
    });
    productPerformanceCache = {
      key,
      expiresAt: Date.now() + CTR_CACHE_TTL_MS,
      rows,
      available: rows.length > 0,
    };
    return { rows, available: rows.length > 0 };
  } catch (error) {
    const failed = {
      rows: [],
      available: false,
      error:
        error instanceof Error
          ? error.message
          : "BigQuery product performance failed",
    };
    productPerformanceCache = {
      key,
      expiresAt: Date.now() + BIGQUERY_FAILURE_CACHE_TTL_MS,
      ...failed,
    };
    return failed;
  }
}

function bigQuerySql() {
  return `
WITH item_events AS (
  SELECT
    CASE
      WHEN event_date BETWEEN PARSE_DATE('%Y%m%d', @currentFrom)
          AND PARSE_DATE('%Y%m%d', @currentTo) THEN 'current'
      ELSE 'previous'
    END AS period,
    event_name,
    SAFE_CAST(NULLIF(TRIM(item_id), '') AS INT64) AS goods_ref
  FROM ${productEventsTable()}
  WHERE (
      event_date BETWEEN PARSE_DATE('%Y%m%d', @currentFrom)
        AND PARSE_DATE('%Y%m%d', @currentTo)
      OR event_date BETWEEN PARSE_DATE('%Y%m%d', @previousFrom)
        AND PARSE_DATE('%Y%m%d', @previousTo)
    )
    AND event_name IN ('view_item_list', 'view_item')
    AND ${ga4RealProductEventsSql}
)
SELECT
  period,
  goods_ref,
  COUNTIF(event_name = 'view_item_list') AS impressions,
  COUNTIF(event_name = 'view_item') AS clicks
FROM item_events
WHERE goods_ref IS NOT NULL
GROUP BY period, goods_ref
`;
}

async function readCtr(
  products: ProductLite[],
  today: string,
  syncedAt: string | null,
): Promise<CtrSummary> {
  const ranges = monthRanges(today);
  const key = `in-stock-v2:${Object.values(ranges).join(":")}:${syncedAt || ""}:${products.length}`;
  if (ctrCache && ctrCache.key === key && ctrCache.expiresAt > Date.now())
    return ctrCache.value;

  try {
    const rows = await readThroughBigQueryCache<CtrRow[]>({
      namespace: "product-dashboard-ctr",
      key: `v2-no-test-traffic:${today}:${productEventsTable()}:${Object.values(ranges).join(":")}`,
      load: async () => {
        const bigQuery = new BigQuery({
          projectId:
            process.env.BIGQUERY_PROJECT_ID || "maximal-furnace-385413",
        });
        const [rawRows] = await bigQuery.query({
          query: bigQuerySql(),
          params: {
            currentFrom: ranges.currentFrom.replaceAll("-", ""),
            currentTo: ranges.currentTo.replaceAll("-", ""),
            previousFrom: ranges.previousFrom.replaceAll("-", ""),
            previousTo: ranges.previousTo.replaceAll("-", ""),
          },
          location: "EU",
          maximumBytesBilled: "50000000000",
        });
        return rawRows as CtrRow[];
      },
    });
    const productByRef = new Map(
      // Compare both periods for the same currently in-stock assortment.
      products
        .filter((product) => !product.deleted && product.statusId === 5)
        .map((product) => [product.goodsRef, product]),
    );
    const byRef = new Map<
      number,
      {
        current?: { impressions: number; clicks: number };
        previous?: { impressions: number; clicks: number };
      }
    >();
    for (const row of rows) {
      const goodsRef = scalar(row.goods_ref);
      if (!productByRef.has(goodsRef)) continue;
      const current = byRef.get(goodsRef) || {};
      current[row.period] = {
        impressions: scalar(row.impressions),
        clicks: scalar(row.clicks),
      };
      byRef.set(goodsRef, current);
    }

    const segments = Object.keys(OVERVIEW_SEGMENTS) as OverviewSegment[];
    const emptyTotals = () => Object.fromEntries(segments.map((key) => [key, { impressions: 0, clicks: 0 }])) as Record<OverviewSegment, { impressions: number; clicks: number }>;
    const totals = emptyTotals();
    const previousTotals = emptyTotals();
    let totalImpressions = 0;
    let totalClicks = 0;
    let scoreTile = 0;
    let scoreSanitary = 0;
    let improvedTile = 0;
    let improvedSanitary = 0;
    let declinedTile = 0;
    let declinedSanitary = 0;

    const cohorts = buildOverviewCohorts([], []);
    for (const [goodsRef, periods] of byRef) {
      const product = productByRef.get(goodsRef)!;
      const segment = overviewSegmentOf(product);
      const current = periods.current;
      const previous = periods.previous;
      if (previous) {
        previousTotals[segment].impressions += previous.impressions;
        previousTotals[segment].clicks += previous.clicks;
      }
      if (current) {
        cohorts[segment].current.push(product);
        totals[segment].impressions += current.impressions;
        totals[segment].clicks += current.clicks;
        totalImpressions += current.impressions;
        totalClicks += current.clicks;
      }
      if (
        !current ||
        !previous ||
        current.impressions < CTR_MIN_IMPRESSIONS ||
        previous.impressions < CTR_MIN_IMPRESSIONS
      )
        continue;
      const currentCtr = current.clicks / current.impressions;
      const previousCtr = previous.clicks / previous.impressions;
      if (currentCtr > previousCtr) {
        cohorts[segment].added.push(product);
        if (segment === "tile") {
          scoreTile++;
          improvedTile++;
        } else if (segment === "sanitary") {
          scoreSanitary++;
          improvedSanitary++;
        }
      } else if (currentCtr < previousCtr) {
        cohorts[segment].removed.push(product);
        if (segment === "tile") {
          scoreTile--;
          declinedTile++;
        } else if (segment === "sanitary") {
          scoreSanitary--;
          declinedSanitary++;
        }
      }
    }

    const ctr = (segment: OverviewSegment) =>
      totals[segment].impressions > 0
        ? (totals[segment].clicks / totals[segment].impressions) * 100
        : null;
    const change = (segment: OverviewSegment) => {
      const currentCtr = ctr(segment);
      const previous = previousTotals[segment];
      return currentCtr != null && previous.impressions > 0
        ? currentCtr - (previous.clicks / previous.impressions) * 100
        : null;
    };
    const value: CtrSummary = {
      cohorts,
      segments: Object.fromEntries(segments.map((segment) => [segment, {
        ctr: ctr(segment), change: change(segment),
        improved: cohorts[segment].added.length, declined: cohorts[segment].removed.length,
      }])),
      changeTile: change("tile"),
      changeSanitary: change("sanitary"),
      available: totalImpressions > 0,
      benchmark:
        totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : null,
      tile: ctr("tile"),
      sanitary: ctr("sanitary"),
      scoreTile,
      scoreSanitary,
      improvedTile,
      improvedSanitary,
      declinedTile,
      declinedSanitary,
    };
    ctrCache = { key, expiresAt: Date.now() + CTR_CACHE_TTL_MS, value };
    return value;
  } catch (error) {
    const value: CtrSummary = {
      cohorts: buildOverviewCohorts([], []),
      available: false,
      benchmark: null,
      tile: null,
      sanitary: null,
      changeTile: null,
      changeSanitary: null,
      scoreTile: 0,
      scoreSanitary: 0,
      improvedTile: 0,
      improvedSanitary: 0,
      declinedTile: 0,
      declinedSanitary: 0,
      error: error instanceof Error ? error.message : "CTR unavailable",
    };
    ctrCache = {
      key,
      expiresAt: Date.now() + BIGQUERY_FAILURE_CACHE_TTL_MS,
      value,
    };
    return value;
  }
}

function normalizeFilters(input: DashboardFilters): Required<DashboardFilters> {
  const exportAll = input.exportAll === true;
  return {
    overviewSelection: input.view == null || input.view === "overview"
      ? normalizeOverviewSelection(input.overviewSelection) : null,
    view:
      input.view === "new" ||
      input.view === "categories" ||
      input.view === "products"
        ? input.view
        : "overview",
    page: exportAll ? 1 : Math.max(1, Number(input.page) || 1),
    limit: exportAll
      ? Math.min(250_000, Math.max(1, Number(input.limit) || 250_000))
      : Math.min(100, Math.max(1, Number(input.limit) || 15)),
    exportAll,
    dailyMonth: String(input.dailyMonth || ""),
    overviewFrom: String(input.overviewFrom || ""),
    overviewTo: String(input.overviewTo || ""),
    includeAnalytics: input.includeAnalytics !== false,
    search: String(input.search || "").trim(),
    promotionCodes: normalizePromotionCodes(input.promotionCodes),
    bulkIds: Array.isArray(input.bulkIds)
      ? input.bulkIds.filter(Number.isFinite).slice(0, 5000)
      : [],
    categoryId: Number.isFinite(input.categoryId)
      ? Number(input.categoryId)
      : null,
    brandId: Number.isFinite(input.brandId) ? Number(input.brandId) : null,
    statusId:
      input.view === "new"
        ? null
        : Number.isFinite(input.statusId)
          ? Number(input.statusId)
          : null,
    processingStatus:
      input.view !== "products"
        ? "all"
        : input.processingStatus === "all" ||
            input.processingStatus === "processed" ||
            input.processingStatus === "unprocessed" ||
            CONTENT_REVIEW_MANAGERS.includes(
              input.processingStatus as ContentReviewManager,
            )
          ? input.processingStatus || "unprocessed"
          : "unprocessed",
    minPrice: Number.isFinite(input.minPrice) ? Number(input.minPrice) : null,
    maxPrice: Number.isFinite(input.maxPrice) ? Number(input.maxPrice) : null,
    priceType:
      input.priceType === "promo" || input.priceType === "regular"
        ? input.priceType
        : "all",
    minStock: Number.isFinite(input.minStock) ? Number(input.minStock) : null,
    maxStock: Number.isFinite(input.maxStock) ? Number(input.maxStock) : null,
    productSortKey: normalizeProductSortKey(input.productSortKey),
    productSortDirection: input.productSortDirection === "asc" ? "asc" : "desc",
    productSignal:
      input.productSignal === "highImpressions" ||
      input.productSignal === "lowCtr" ||
      input.productSignal === "lowAtc" ||
      input.productSignal === "poorContent"
        ? input.productSignal
        : null,
  };
}

/** The filters that choose products. Anything not listed here as presentation stays in the key. */
function selectionKey(filters: ReturnType<typeof normalizeFilters>): string {
  const presentation = new Set(["page", "limit", "exportAll", "productSortKey", "productSortDirection",
    "dailyMonth", "overviewFrom", "overviewTo", "includeAnalytics"]);
  return JSON.stringify(Object.entries(filters).filter(([name]) => !presentation.has(name))
    .sort(([left], [right]) => left.localeCompare(right)));
}

async function buildDashboard(input: DashboardFilters) {
  const filters = normalizeFilters(input);
  const today = dateInKyiv();
  const ranges = monthRanges(today);
  const needsSnapshots =
    filters.view === "overview" || filters.view === "categories";
  const needsAttributes =
    filters.view === "overview" ||
    filters.view === "new" ||
    filters.view === "categories" ||
    filters.view === "products";
  const [
    products,
    syncedAt,
    syncState,
    snapshots,
    attrIndex,
    requiredAttrs,
    assignedNewProductCodes,
    processedReviews,
  ] = await Promise.all([
    readAllLite(),
    readLiteSyncedAt(),
    readSyncState(),
    needsSnapshots ? listSnapshotDates() : Promise.resolve([]),
    needsAttributes
      ? readProductAttributeIndex()
      : Promise.resolve(new Map<number, { id: number; name: string }[]>()),
    needsAttributes
      ? readRequiredAttrs()
      : Promise.resolve({} as RequiredAttrsConfig),
    filters.view === "new"
      ? listAssignedNewProductCodes()
      : Promise.resolve(new Set<number>()),
    filters.view === "products"
      ? listContentProductReviews()
      : Promise.resolve([]),
  ]);
  const processedManagerByCode = new Map(
    processedReviews.map((review) => [review.code, review.manager]),
  );
  const processedProductCodes = new Set(processedManagerByCode.keys());
  const comparisonDate =
    snapshots.find((snapshot) => snapshot.date < today)?.date || null;
  const promoBaselineDate = snapshots.find((snapshot) => snapshot.date < ranges.currentFrom)?.date
    || snapshots.filter((snapshot) => snapshot.date <= today).at(-1)?.date || null;
  const promoBaselineSnapshot = filters.view === "overview" && promoBaselineDate
    ? await readDailySnapshot(promoBaselineDate) : null;
  const productAnalysisCacheKey = `${today}:${syncedAt || ""}:${products.length}:${JSON.stringify(requiredAttrs)}`;
  const cachedProductAnalysis =
    filters.view === "products" &&
    productAnalysisCache?.key === productAnalysisCacheKey &&
    productAnalysisCache.attributeIndex === attrIndex &&
    productAnalysisCache.expiresAt > Date.now()
      ? productAnalysisCache.value
      : null;
  const needsProductAnalysisLoad =
    filters.view === "products" && !cachedProductAnalysis;
  const [
    comparisonSnapshot,
    ctr,
    monthlyCtrDataset,
    productPerformanceDataset,
  ] = await Promise.all([
    comparisonDate ? readDailySnapshot(comparisonDate) : Promise.resolve(null),
    filters.view === "overview" && ((!filters.overviewFrom && filters.includeAnalytics) || filters.overviewSelection?.metric === "ctr")
      ? readCtr(products, today, syncedAt)
      : Promise.resolve<CtrSummary>({
          cohorts: buildOverviewCohorts([], []),
          available: false,
          benchmark: null,
          tile: null,
          sanitary: null,
          changeTile: null,
          changeSanitary: null,
          scoreTile: 0,
          scoreSanitary: 0,
          improvedTile: 0,
          improvedSanitary: 0,
          declinedTile: 0,
          declinedSanitary: 0,
        }),
    filters.view === "categories" || needsProductAnalysisLoad
      ? readMonthlyCtr(today)
      : Promise.resolve<MonthlyCtrDataset>({ rows: [], available: false }),
    needsProductAnalysisLoad
      ? readProductPerformance(today)
      : Promise.resolve<ProductPerformanceDataset>({
          rows: [],
          available: false,
        }),
  ]);
  const previousProducts = comparisonSnapshot?.products || products;
  const emptyProducts: ProductLite[] = [];
  const isOverview = filters.view === "overview";
  const currentNew = isOverview
    ? products.filter(
        (product) =>
          !product.deleted &&
          product.statusId === 5 &&
          !isHiddenNewProductDate(product.firstSeenAt) &&
          inDateRange(
            product.firstSeenAt,
            ranges.currentFrom,
            ranges.currentTo,
          ),
      )
    : emptyProducts;
  const previousNew = isOverview
    ? previousProducts.filter(
        (product) =>
          !product.deleted &&
          product.statusId === 5 &&
          !isHiddenNewProductDate(product.firstSeenAt) &&
          inDateRange(
            product.firstSeenAt,
            ranges.currentFrom,
            comparisonDate || ranges.currentTo,
          ),
      )
    : emptyProducts;
  const inactiveTracking = isOverview ? readInactiveTracking() : null;
  const currentMonthTracked = inactiveTracking?.month === today.slice(0, 7);
  const trackedInactiveIds = new Set(currentMonthTracked ? inactiveTracking?.trackedIds || [] : []);
  const currentInactive = isOverview
    ? products.filter((product) => trackedInactiveIds.has(product.id) && isInactive(product))
    : emptyProducts;
  const previousInactive = isOverview && inactiveTracking
    ? currentMonthTracked ? inactiveTracking.baseline : []
    : emptyProducts;
  // Existing promotions form the month-opening baseline, never the new month count.
  const openingPromoIds = new Set((promoBaselineSnapshot?.products || products)
    .filter((product) => !product.deleted && hasPromoPrice(product)).map((product) => product.id));
  const currentPromo = isOverview
    ? products.filter(
        (product) => !product.deleted && hasPromoPrice(product) && !openingPromoIds.has(product.id),
      )
    : emptyProducts;
  const previousPromo = isOverview && promoBaselineSnapshot && comparisonDate && comparisonDate >= ranges.currentFrom
    ? previousProducts.filter(
        (product) => !product.deleted && hasPromoPrice(product) && !openingPromoIds.has(product.id),
      )
    : emptyProducts;

  const cohorts = {
    activeProducts: buildOverviewCohorts(
      isOverview ? products.filter((p) => isActivatedInRange(p, ranges.currentFrom, today)) : [],
      isOverview ? previousProducts.filter((p) => isActivatedInRange(p, ranges.currentFrom, comparisonDate || today)) : [],
    ),
    newProducts: buildOverviewCohorts(currentNew, previousNew),
    inactiveProducts: buildOverviewCohorts(currentInactive, previousInactive),
    promoProducts: buildOverviewCohorts(currentPromo, previousPromo),
    ctr: ctr.cohorts,
  };
  const selection = filters.overviewSelection;
  const selectedCohort = selection ? cohorts[selection.metric][selection.segment] : null;
  const catalogProducts = selection && selectedCohort
    ? selectOverviewRows(selectedCohort, selection.scope, products) : products;
  const comparesMonths = selection?.metric === "ctr";
  const overviewDrilldown = selection && selectedCohort ? {
    ...selection,
    currentCount: selectedCohort.current.length,
    added: selectedCohort.added.length,
    removed: selectedCohort.removed.length,
    delta: selectedCohort.added.length - selectedCohort.removed.length,
    currentFrom: ranges.currentFrom,
    currentTo: today,
    previousFrom: comparesMonths ? ranges.previousFrom : null,
    previousTo: selection.metric === "inactiveProducts"
      ? inactiveTracking ? dateInKyiv(new Date(currentMonthTracked ? inactiveTracking.baselineAt : inactiveTracking.syncedAt)) : null
      : comparesMonths ? ranges.previousTo : comparisonDate,
    available: selection.metric === "inactiveProducts"
      ? Boolean(inactiveTracking)
      : selection.metric !== "ctr" || ctr.available,
  } : null;

  const search = filters.search.toLocaleLowerCase("uk");
  const promotionCodes = filters.promotionCodes === null ? null : new Set(filters.promotionCodes);
  const bulkIds = new Set(filters.bulkIds);
  const matchesFacetFilters = (
    product: ProductLite,
    ignoredFacet?: "category" | "brand" | "status",
  ) => {
    if (promotionCodes && !promotionCodes.has(product.code)) return false;
    if (
      ignoredFacet !== "category" &&
      filters.categoryId != null &&
      product.categoryId !== filters.categoryId
    )
      return false;
    if (
      ignoredFacet !== "brand" &&
      filters.brandId != null &&
      product.brandId !== filters.brandId
    )
      return false;
    if (ignoredFacet !== "status" && filters.statusId != null) {
      if (
        filters.statusId === -1
          ? !product.deleted
          : product.deleted || product.statusId !== filters.statusId
      )
        return false;
    }
    return true;
  };
  const matchesBaseFilters = (product: ProductLite, ignoredFacet?: "category" | "brand" | "status" | "processing" | "price") => {
      if (
        !matchesFacetFilters(
          product,
          ignoredFacet === "processing" || ignoredFacet === "price" ? undefined : ignoredFacet,
        )
      )
        return false;
      if (ignoredFacet !== "price" && filters.priceType === "promo" && !hasPromoPrice(product))
        return false;
      if (ignoredFacet !== "price" && filters.priceType === "regular" && hasPromoPrice(product))
        return false;
      if (
        ignoredFacet !== "processing" &&
        filters.view === "products" &&
        filters.processingStatus === "processed" &&
        !processedProductCodes.has(product.code)
      ) return false;
      if (
        ignoredFacet !== "processing" &&
        filters.view === "products" &&
        filters.processingStatus === "unprocessed" &&
        processedProductCodes.has(product.code)
      ) return false;
      if (
        ignoredFacet !== "processing" &&
        filters.view === "products" &&
        filters.processingStatus !== "all" &&
        filters.processingStatus !== "processed" &&
        filters.processingStatus !== "unprocessed" &&
        processedManagerByCode.get(product.code) !== filters.processingStatus
      ) return false;
      if (
        filters.view === "new" &&
        (isHiddenNewProductDate(product.firstSeenAt) ||
          !inDateRange(product.firstSeenAt, NEW_PRODUCT_TRACKING_START, today) ||
          assignedNewProductCodes.has(product.code))
      )
        return false;
      if (
        search &&
        !`${product.code} ${product.goodsRef} ${product.sku || ""} ${product.name} ${product.brand}`
          .toLocaleLowerCase("uk")
          .includes(search)
      )
        return false;
      if (
        bulkIds.size &&
        !bulkIds.has(product.code) &&
        !bulkIds.has(product.goodsRef) &&
        !bulkIds.has(product.id)
      )
        return false;
      if (filters.minPrice != null && (product.price ?? 0) < filters.minPrice)
        return false;
      if (filters.maxPrice != null && (product.price ?? 0) > filters.maxPrice)
        return false;
      if (
        filters.minStock != null &&
        (product.stockQty ?? 0) < filters.minStock
      )
        return false;
      if (
        filters.maxStock != null &&
        (product.stockQty ?? 0) > filters.maxStock
      )
        return false;
      return true;
    };
  const filtered = catalogProducts
    .filter((product) => matchesBaseFilters(product))
    .sort((left, right) => right.firstSeenAt.localeCompare(left.firstSeenAt));

  const attributeNameById = new Map<number, string>();
  for (const attributes of attrIndex.values()) {
    for (const attribute of attributes) {
      if (!attributeNameById.has(attribute.id))
        attributeNameById.set(attribute.id, attribute.name);
    }
  }
  const missingRequiredAttributes = (product: ProductLite) => {
    const required = requiredAttrs[String(product.categoryId)] || [];
    if (!required.length) return [];
    const present = new Set(
      (attrIndex.get(product.id) || []).map((attribute) => attribute.id),
    );
    return required
      .filter((attributeId) => !present.has(attributeId))
      .map(
        (attributeId) =>
          attributeNameById.get(attributeId) || `Атрибут #${attributeId}`,
      );
  };
  const missingRequiredCount = (product: ProductLite) =>
    missingRequiredAttributes(product).length;

  const facetRows = <K extends string | number>(
    values: Map<K, { name: string; count: number }>,
  ) =>
    [...values.entries()]
      .map(([key, value]) => ({ key: String(key), ...value }))
      .sort(
        (left, right) =>
          right.count - left.count || left.name.localeCompare(right.name, "uk"),
      );
  const categoryMap = new Map<number, { name: string; count: number }>();
  const brandMap = new Map<number, { name: string; count: number }>();
  const statusMap = new Map<number, { name: string; count: number }>();
  for (const product of catalogProducts.filter((item) => matchesBaseFilters(item, "category"))) {
    const category = categoryMap.get(product.categoryId) || {
      name: product.categoryName || product.categoryPath || "Без категорії",
      count: 0,
    };
    category.count++;
    categoryMap.set(product.categoryId, category);
  }
  for (const product of catalogProducts.filter((item) => matchesBaseFilters(item, "brand"))) {
    if (product.brandId != null) {
      const brand = brandMap.get(product.brandId) || {
        name: product.brand || "Без бренду",
        count: 0,
      };
      brand.count++;
      brandMap.set(product.brandId, brand);
    }
  }
  for (const product of catalogProducts.filter((item) => matchesBaseFilters(item, "status"))) {
    const statusId = product.deleted ? -1 : product.statusId;
    const status = statusMap.get(statusId) || {
      name: product.deleted ? "Архів" : product.statusName,
      count: 0,
    };
    status.count++;
    statusMap.set(statusId, status);
  }
  const processingFacetProducts = catalogProducts.filter((item) =>
    matchesBaseFilters(item, "processing"),
  );
  const processingFacets = [
    {
      key: "unprocessed",
      name: "Не оброблені менеджером",
      count: processingFacetProducts.filter(
        (product) => !processedProductCodes.has(product.code),
      ).length,
    },
    ...CONTENT_REVIEW_MANAGERS.map((manager) => ({
      key: manager,
      name: manager,
      count: processingFacetProducts.filter(
        (product) => processedManagerByCode.get(product.code) === manager,
      ).length,
    })),
    {
      key: "all",
      name: "Усі товари",
      count: processingFacetProducts.length,
    },
  ];

  const priceFacetProducts = catalogProducts.filter((item) =>
    matchesBaseFilters(item, "price"),
  );
  const promoPriceCount = priceFacetProducts.filter(hasPromoPrice).length;
  const priceTypeFacets = [
    { key: "all", name: "Усі ціни", count: priceFacetProducts.length },
    { key: "promo", name: "Акційна ціна", count: promoPriceCount },
    { key: "regular", name: "Без акційної ціни", count: priceFacetProducts.length - promoPriceCount },
  ];

  const categoryAnalysis = [] as Array<{
    categoryId: number;
    categoryName: string;
    total: number;
    totalDelta: number;
    withPhotosPct: number;
    withPhotosDelta: number;
    missingAttrsPct: number | null;
    available: number;
    availableDelta: number;
    inactive: number;
    inactiveDelta: number;
  }>;
  let categoryCtrAvailable = false;
  let categoryCtrError = "";
  let categoryCtrSummary = {
    currentThree: [] as Array<{
      month: string;
      pdpCtr: number | null;
      atcCtr: number | null;
    }>,
    lastYear: [] as Array<{
      month: string;
      pdpCtr: number | null;
      atcCtr: number | null;
    }>,
  };
  let categoryTrendForecast = {
    available: false,
    forecastMonth: categoryCtrMonths(today).forecastMonth,
    candidates: [] as Array<{
      categoryId: number;
      categoryName: string;
      score: number;
      potential: "high" | "medium" | "watch";
      seasonalityPct: number;
      recentTrafficPct: number;
      recentAtcPct: number | null;
      historyYears: number;
      latestImpressions: number;
    }>,
  };
  if (filters.view === "categories") {
    const previousFiltered = previousProducts.filter((product) =>
      matchesFacetFilters(product),
    );
    const previousByCategory = new Map<number, ProductLite[]>();
    for (const product of previousFiltered) {
      const rows = previousByCategory.get(product.categoryId) || [];
      rows.push(product);
      previousByCategory.set(product.categoryId, rows);
    }
    const ctrDataset = monthlyCtrDataset;
    categoryCtrAvailable = ctrDataset.available;
    categoryCtrError = ctrDataset.error || "";
    const ctrByRefMonth = new Map<
      string,
      {
        impressions: number;
        clicks: number;
        productViews: number;
        addToCart: number;
      }
    >();
    for (const row of ctrDataset.rows) {
      const key = `${scalar(row.goods_ref)}:${monthScalar(row.month)}`;
      const metric = ctrByRefMonth.get(key) || {
        impressions: 0,
        clicks: 0,
        productViews: 0,
        addToCart: 0,
      };
      metric.impressions += scalar(row.impressions);
      metric.clicks += scalar(row.clicks);
      metric.productViews += scalar(row.product_views);
      metric.addToCart += scalar(row.add_to_cart);
      ctrByRefMonth.set(key, metric);
    }
    const monthConfig = categoryCtrMonths(today);
    const byCategory = new Map<number, ProductLite[]>();
    for (const product of filtered) {
      const rows = byCategory.get(product.categoryId) || [];
      rows.push(product);
      byCategory.set(product.categoryId, rows);
    }
    const pct = (value: number, total: number) =>
      total ? Math.round((value / total) * 1000) / 10 : 0;
    const categoryCtr = (rows: ProductLite[], month: string) => {
      let impressions = 0;
      let clicks = 0;
      let productViews = 0;
      let addToCart = 0;
      for (const product of rows) {
        const metric = ctrByRefMonth.get(`${product.goodsRef}:${month}`);
        if (!metric) continue;
        impressions += metric.impressions;
        clicks += metric.clicks;
        productViews += metric.productViews;
        addToCart += metric.addToCart;
      }
      return {
        impressions,
        clicks,
        productViews,
        addToCart,
        pdpCtr: impressions > 0 ? (clicks / impressions) * 100 : null,
        atcCtr: productViews > 0 ? (addToCart / productViews) * 100 : null,
      };
    };
    const selectedCategoryRefs =
      filters.categoryId == null
        ? null
        : new Set(
            products
              .filter((product) => product.categoryId === filters.categoryId)
              .map((product) => product.goodsRef),
          );
    const category3Scores = new Map<
      string,
      { products: Set<number>; impressions: number; productViews: number }
    >();
    if (selectedCategoryRefs) {
      for (const row of ctrDataset.rows) {
        const goodsRef = scalar(row.goods_ref);
        const category3 = String(row.item_category3 || "").trim();
        if (!category3 || !selectedCategoryRefs.has(goodsRef)) continue;
        const score = category3Scores.get(category3) || {
          products: new Set<number>(),
          impressions: 0,
          productViews: 0,
        };
        score.products.add(goodsRef);
        score.impressions += scalar(row.impressions);
        score.productViews += scalar(row.product_views);
        category3Scores.set(category3, score);
      }
    }
    const historicalCategory3 = [...category3Scores.entries()].sort(
      (left, right) =>
        right[1].products.size - left[1].products.size ||
        right[1].impressions - left[1].impressions ||
        right[1].productViews - left[1].productViews,
    )[0]?.[0];
    const filteredRefs = new Set(filtered.map((product) => product.goodsRef));
    const restrictSummaryToCurrentRefs =
      !historicalCategory3 ||
      filters.brandId != null ||
      filters.statusId != null;
    const summaryMetric = (month: string) => {
      let impressions = 0;
      let clicks = 0;
      let productViews = 0;
      let addToCart = 0;
      for (const row of ctrDataset.rows) {
        if (monthScalar(row.month) !== month) continue;
        if (
          historicalCategory3 &&
          String(row.item_category3 || "").trim() !== historicalCategory3
        )
          continue;
        if (
          restrictSummaryToCurrentRefs &&
          !filteredRefs.has(scalar(row.goods_ref))
        )
          continue;
        impressions += scalar(row.impressions);
        clicks += scalar(row.clicks);
        productViews += scalar(row.product_views);
        addToCart += scalar(row.add_to_cart);
      }
      return { impressions, clicks, productViews, addToCart };
    };
    const series = (months: string[]) =>
      months.map((month) => {
        const values = summaryMetric(month);
        return {
          month,
          pdpCtr:
            values.impressions > 0
              ? (values.productViews / values.impressions) * 100
              : null,
          atcCtr:
            values.productViews > 0
              ? (values.addToCart / values.productViews) * 100
              : null,
        };
      });
    categoryCtrSummary = {
      currentThree: series(monthConfig.currentThree),
      lastYear: series(monthConfig.lastYear),
    };
    const trendSignalScore = (ratio: number) =>
      Math.max(0, Math.min(100, (ratio - 0.5) * 100));
    const growthPct = (ratio: number) => Math.round((ratio - 1) * 1000) / 10;
    const forecastCandidates: typeof categoryTrendForecast.candidates = [];
    for (const [categoryId, rows] of byCategory) {
      const before = previousByCategory.get(categoryId) || [];
      const withPhotos = rows.filter(
        (product) => product.imagesCount > 0,
      ).length;
      const beforeWithPhotos = before.filter(
        (product) => product.imagesCount > 0,
      ).length;
      const available = rows.filter(
        (product) =>
          !product.deleted &&
          (product.statusId === 5 || product.statusId === 3),
      ).length;
      const beforeAvailable = before.filter(
        (product) =>
          !product.deleted &&
          (product.statusId === 5 || product.statusId === 3),
      ).length;
      const inactive = rows.filter(isInactive).length;
      const beforeInactive = before.filter(isInactive).length;
      const seasonalRatios = monthConfig.seasonalPairs.flatMap((pair) => {
        const previous = categoryCtr(rows, pair.previousMonth);
        const target = categoryCtr(rows, pair.targetMonth);
        return previous.impressions >= CATEGORY_FORECAST_MIN_IMPRESSIONS &&
          target.impressions >= 50
          ? [target.impressions / previous.impressions]
          : [];
      });
      const recentPrevious = categoryCtr(rows, monthConfig.currentThree[1]);
      const recent = categoryCtr(rows, monthConfig.currentThree[2]);
      const recentTrafficRatio =
        recentPrevious.impressions >= CATEGORY_FORECAST_MIN_IMPRESSIONS &&
        recent.impressions >= 50
          ? recent.impressions / recentPrevious.impressions
          : null;
      const recentAtcRatio =
        recentPrevious.addToCart >= CATEGORY_FORECAST_MIN_ATC
          ? recent.addToCart / recentPrevious.addToCart
          : null;
      if (seasonalRatios.length >= 1 && recentTrafficRatio != null) {
        const seasonalityRatio = median(seasonalRatios);
        const weightedSignals = [
          { weight: 0.5, score: trendSignalScore(seasonalityRatio) },
          { weight: 0.3, score: trendSignalScore(recentTrafficRatio) },
          ...(recentAtcRatio == null
            ? []
            : [{ weight: 0.2, score: trendSignalScore(recentAtcRatio) }]),
        ];
        const weightTotal = weightedSignals.reduce(
          (total, signal) => total + signal.weight,
          0,
        );
        const score = Math.round(
          weightedSignals.reduce(
            (total, signal) => total + signal.weight * signal.score,
            0,
          ) / weightTotal,
        );
        forecastCandidates.push({
          categoryId,
          categoryName:
            rows[0]?.categoryName || rows[0]?.categoryPath || "Без категорії",
          score,
          potential: score >= 70 ? "high" : score >= 55 ? "medium" : "watch",
          seasonalityPct: growthPct(seasonalityRatio),
          recentTrafficPct: growthPct(recentTrafficRatio),
          recentAtcPct:
            recentAtcRatio == null ? null : growthPct(recentAtcRatio),
          historyYears: seasonalRatios.length,
          latestImpressions: recent.impressions,
        });
      }
      categoryAnalysis.push({
        categoryId,
        categoryName:
          rows[0]?.categoryName || rows[0]?.categoryPath || "Без категорії",
        total: rows.length,
        totalDelta: rows.length - before.length,
        withPhotosPct: pct(withPhotos, rows.length),
        withPhotosDelta:
          Math.round(
            (pct(withPhotos, rows.length) -
              pct(beforeWithPhotos, before.length)) *
              10,
          ) / 10,
        missingAttrsPct: requiredAttrs[String(categoryId)]?.length
          ? pct(
              rows.filter((product) => missingRequiredCount(product) > 0)
                .length,
              rows.length,
            )
          : null,
        available,
        availableDelta: available - beforeAvailable,
        inactive,
        inactiveDelta: inactive - beforeInactive,
      });
    }
    categoryAnalysis.sort(
      (left, right) =>
        right.total - left.total ||
        left.categoryName.localeCompare(right.categoryName, "uk"),
    );
    forecastCandidates.sort(
      (left, right) =>
        right.score - left.score ||
        right.latestImpressions - left.latestImpressions ||
        left.categoryName.localeCompare(right.categoryName, "uk"),
    );
    categoryTrendForecast = {
      available: categoryCtrAvailable && forecastCandidates.length > 0,
      forecastMonth: monthConfig.forecastMonth,
      candidates: forecastCandidates.slice(0, 8),
    };
  }

  let productRows: ProductAnalysisRow[] = [];
  let productAnalysis = {
    daily: { points: [] as DailyProductPoint[], year: [] as DailyProductPoint[], summary: undefined as import("@/lib/product-daily-comparison").DailyComparisons | undefined, error: "" },
    available: false,
    error: "",
    contentAvailable: Object.keys(requiredAttrs).length > 0,
    currentThree: [] as Array<{
      month: string;
      ctr: number | null;
      atc: number | null;
    }>,
    lastYear: [] as Array<{
      month: string;
      ctr: number | null;
      atc: number | null;
    }>,
    signalCounts: {
      highImpressions: 0,
      lowCtr: 0,
      lowAtc: 0,
      poorContent: 0,
    },
  };
  if (filters.view === "products") {
    let analysisDataset = cachedProductAnalysis;
    if (!analysisDataset) {
      const performanceDataset = productPerformanceDataset;
      const monthlyDataset = monthlyCtrDataset;
      const performanceByRef = new Map<
        number,
        {
          impressions: number;
          clicks: number;
          productViews: number;
          addToCart: number;
        }
      >();
      for (const row of performanceDataset.rows) {
        performanceByRef.set(scalar(row.goods_ref), {
          impressions: scalar(row.impressions),
          clicks: scalar(row.clicks),
          productViews: scalar(row.product_views),
          addToCart: scalar(row.add_to_cart),
        });
      }
      const monthlyByRef = new Map<string, ProductMetric>();
      for (const row of monthlyDataset.rows) {
        const key = `${scalar(row.goods_ref)}:${monthScalar(row.month)}`;
        const metric = monthlyByRef.get(key) || {
          impressions: 0,
          clicks: 0,
          productViews: 0,
          addToCart: 0,
        };
        metric.impressions += scalar(row.impressions);
        metric.clicks += scalar(row.clicks);
        metric.productViews += scalar(row.product_views);
        metric.addToCart += scalar(row.add_to_cart);
        monthlyByRef.set(key, metric);
      }
      const contentFor = (product: ProductLite) => {
        const required = requiredAttrs[String(product.categoryId)] || [];
        const requiredAttrsConfigured = required.length > 0;
        const missingNames = requiredAttrsConfigured
          ? missingRequiredAttributes(product)
          : [];
        const missing = missingNames.length;
        const photoScore = Math.min(100, (product.imagesCount / 6) * 100);
        const attributeScore = requiredAttrsConfigured
          ? Math.max(0, ((required.length - missing) / required.length) * 100)
          : null;
        const reviewScore = product.reviewsCount > 0 ? 100 : 0;
        return {
          missing,
          missingNames,
          requiredAttrsConfigured,
          photoScore,
          attributeScore,
          reviewScore,
          contentScore:
            attributeScore == null
              ? null
              : Math.round(
                  (photoScore * 0.4 +
                    attributeScore * 0.4 +
                    reviewScore * 0.2) *
                    10,
                ) / 10,
        };
      };
      const baseRows = products.map((product) => {
        const metric = performanceByRef.get(product.goodsRef) || {
          impressions: 0,
          clicks: 0,
          productViews: 0,
          addToCart: 0,
        };
        const content = contentFor(product);
        return {
          ...product,
          discountPct: promoDiscountPct(product),
          missingRequiredAttrsCount: content.missing,
          missingRequiredAttrs: content.missingNames,
          requiredAttrsConfigured: content.requiredAttrsConfigured,
          impressions: metric.impressions,
          pdpViews: metric.productViews,
          ctr:
            metric.impressions > 0
              ? (metric.clicks / metric.impressions) * 100
              : null,
          atc:
            metric.productViews > 0
              ? (metric.addToCart / metric.productViews) * 100
              : null,
          contentScore: content.contentScore,
          photoScore: content.photoScore,
          attributeScore: content.attributeScore,
          reviewScore: content.reviewScore,
        };
      });
      const byCategory = new Map<number, typeof baseRows>();
      for (const row of baseRows) {
        const rows = byCategory.get(row.categoryId) || [];
        rows.push(row);
        byCategory.set(row.categoryId, rows);
      }
      const benchmarks = new Map<
        number,
        {
          p75Impressions: number;
          medianCtr: number;
          medianAtc: number;
          medianContent: number | null;
        }
      >();
      for (const [categoryId, rows] of byCategory) {
        benchmarks.set(categoryId, {
          p75Impressions: percentile(
            rows.map((row) => row.impressions),
            0.75,
          ),
          medianCtr: median(
            rows
              .filter((row) => row.impressions >= 500 && row.ctr != null)
              .map((row) => row.ctr || 0),
          ),
          medianAtc: median(
            rows
              .filter((row) => row.pdpViews >= 50 && row.atc != null)
              .map((row) => row.atc || 0),
          ),
          medianContent: rows.some((row) => row.contentScore != null)
            ? median(
                rows
                  .filter((row) => row.contentScore != null)
                  .map((row) => row.contentScore || 0),
              )
            : null,
        });
      }
      const enriched = baseRows.map((row) => {
        const benchmark = benchmarks.get(row.categoryId)!;
        return {
          ...row,
          categoryP75Impressions: benchmark.p75Impressions,
          categoryMedianCtr: benchmark.medianCtr,
          categoryMedianAtc: benchmark.medianAtc,
          categoryMedianContent: benchmark.medianContent,
        };
      });
      analysisDataset = {
        rows: enriched,
        monthlyByRef,
        available: performanceDataset.available && monthlyDataset.available,
        error: [performanceDataset.error, monthlyDataset.error]
          .filter(Boolean)
          .join(" · "),
        contentAvailable: baseRows.some((row) => row.requiredAttrsConfigured),
      };
      productAnalysisCache = {
        attributeIndex: attrIndex,
        key: productAnalysisCacheKey,
        expiresAt:
          Date.now() +
          (analysisDataset.available
            ? PRODUCT_ANALYSIS_CACHE_TTL_MS
            : BIGQUERY_FAILURE_CACHE_TTL_MS),
        value: analysisDataset,
      };
    }
    const { rows: enriched, monthlyByRef } = analysisDataset;
    const filteredIds = new Set(filtered.map((product) => product.id));
    const selected = enriched.filter((row) => filteredIds.has(row.id));
    const isHighImpressions = (row: ProductAnalysisRow) =>
      row.impressions >= 500 && row.impressions >= row.categoryP75Impressions;
    const isLowCtr = (row: ProductAnalysisRow) =>
      row.impressions >= 500 &&
      row.ctr != null &&
      row.categoryMedianCtr > 0 &&
      row.ctr < row.categoryMedianCtr * 0.7;
    const isLowAtc = (row: ProductAnalysisRow) =>
      row.pdpViews >= 50 &&
      row.atc != null &&
      row.categoryMedianAtc > 0 &&
      row.atc < row.categoryMedianAtc * 0.7;
    const isPoorContent = (row: ProductAnalysisRow) =>
      row.contentScore != null &&
      row.categoryMedianContent != null &&
      row.contentScore < Math.min(70, row.categoryMedianContent * 0.8);
    productAnalysis.signalCounts = {
      highImpressions: selected.filter(isHighImpressions).length,
      lowCtr: selected.filter(isLowCtr).length,
      lowAtc: selected.filter(isLowAtc).length,
      poorContent: selected.filter(isPoorContent).length,
    };
    productRows = selected.filter((row) => {
      if (filters.productSignal === "highImpressions")
        return isHighImpressions(row);
      if (filters.productSignal === "lowCtr") return isLowCtr(row);
      if (filters.productSignal === "lowAtc") return isLowAtc(row);
      if (filters.productSignal === "poorContent") return isPoorContent(row);
      return true;
    });
    productRows.sort((left, right) => {
      if (filters.productSortKey) return compareProductAnalysisRows(left, right, filters.productSortKey, filters.productSortDirection || "desc");
      if (filters.productSignal === "lowCtr")
        return (left.ctr ?? Infinity) - (right.ctr ?? Infinity);
      if (filters.productSignal === "lowAtc")
        return (left.atc ?? Infinity) - (right.atc ?? Infinity);
      if (filters.productSignal === "poorContent")
        return (
          (left.contentScore ?? Infinity) - (right.contentScore ?? Infinity)
        );
      return right.impressions - left.impressions;
    });
    const monthConfig = categoryCtrMonths(today);
    const aggregateMonth = (month: string) => {
      let impressions = 0;
      let clicks = 0;
      let productViews = 0;
      let addToCart = 0;
      for (const row of productRows) {
        const metric = monthlyByRef.get(`${row.goodsRef}:${month}`);
        if (!metric) continue;
        impressions += metric.impressions;
        clicks += metric.clicks;
        productViews += metric.productViews;
        addToCart += metric.addToCart;
      }
      return {
        month,
        ctr: impressions > 0 ? (clicks / impressions) * 100 : null,
        atc: productViews > 0 ? (addToCart / productViews) * 100 : null,
      };
    };
    productAnalysis = {
      ...productAnalysis,
      available: analysisDataset.available,
      error: analysisDataset.error,
      contentAvailable: analysisDataset.contentAvailable,
      daily: await buildProductDailyDynamics(today, productRows, enriched, productEventsTable(), filters.dailyMonth || today.slice(0,7), selectionKey(filters)),
      currentThree: monthConfig.currentThree.map(aggregateMonth),
      lastYear: monthConfig.lastYear.map(aggregateMonth),
    };
  }

  const scoreForProduct = (product: ProductLite) => {
    const required = requiredAttrs[String(product.categoryId)] || [];
    if (!required.length) return null;
    return Math.round((Math.min(100, product.imagesCount / 6 * 100) * .4 + Math.max(0, (required.length - missingRequiredCount(product)) / required.length * 100) * .4 + (product.reviewsCount > 0 ? 20 : 0)) * 10) / 10;
  };
  const scores = filtered.map(scoreForProduct).filter((score): score is number => score != null);
  const overviewPeriod = filters.view === "overview"
    ? await buildOverviewPeriod(filtered, filters.overviewFrom || ranges.currentFrom, filters.overviewTo || today, productEventsTable(), scores.length ? scores.reduce((a,b)=>a+b,0)/scores.length : null, filters.includeAnalytics, selectionKey(filters)) : null;
  if (overviewPeriod) {
    // Save the whole catalog, then compare the current selection on each saved day.
    const yesterday = new Date(`${today}T12:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate()-1);
    const historyFrom = [overviewPeriod.year[0]?.date, overviewPeriod.month[0]?.date, overviewPeriod.from, `${today.slice(0,7)}-01`, yesterday.toISOString().slice(0,10)].filter((date): date is string => Boolean(date)).sort()[0];
    const historyDates = [...overviewPeriod.current, ...overviewPeriod.year, ...overviewPeriod.month].map(point => point.date);
    historyDates.push(yesterday.toISOString().slice(0,10));
    for (let day = 1; day <= Number(today.slice(8)); day++) historyDates.push(`${today.slice(0,8)}${String(day).padStart(2,"0")}`);
    const history = await readProductContentHistory(today, filtered.map(product => product.code), products.map(product => ({ code: product.code, contentScore: scoreForProduct(product) })), historyFrom, today, historyDates);
    overviewPeriod.contentScoreChange = contentScoreChange(today, overviewPeriod.contentScore, history.scores);
    overviewPeriod.contentScoreError = history.error;
    for (const series of [overviewPeriod.current, overviewPeriod.year, overviewPeriod.month]) {
      for (const point of series) point.contentScore = history.scores.get(point.date) ?? null;
    }
  }
  const offset = (filters.page - 1) * filters.limit;
  const outputRows = filters.view === "products" ? productRows : filtered;
  return {
    overviewPeriod,
    overviewDrilldown,
    currentDate: today,
    monthFrom: ranges.currentFrom,
    comparisonDate,
    syncedAt,
    syncState,
    metrics: {
      activeProducts: overviewMetric(cohorts.activeProducts),
      newProducts: overviewMetric(cohorts.newProducts),
      inactiveProducts: overviewMetric(cohorts.inactiveProducts),
      promoProducts: overviewMetric(cohorts.promoProducts),
      ctr: {
        segments: ctr.segments || {},
        changeTile: ctr.changeTile,
        changeSanitary: ctr.changeSanitary,
        tile: ctr.tile,
        sanitary: ctr.sanitary,
        deltaTile: ctr.scoreTile,
        deltaSanitary: ctr.scoreSanitary,
        benchmark: ctr.benchmark,
        available: ctr.available,
        improvedTile: ctr.improvedTile,
        improvedSanitary: ctr.improvedSanitary,
        declinedTile: ctr.declinedTile,
        declinedSanitary: ctr.declinedSanitary,
        error: ctr.error || "",
      },
    },
    facets: {
      categories: facetRows(categoryMap),
      brands: facetRows(brandMap),
      statuses: facetRows(statusMap),
      processing: processingFacets,
      priceTypes: priceTypeFacets,
      colors: CHART_COLORS,
    },
    rows: outputRows.slice(offset, offset + filters.limit).map((product) => ({
      ...product,
      ...(filters.view === "products"
        ? {}
        : {
            missingRequiredAttrsCount: missingRequiredCount(product),
            requiredAttrsConfigured: Boolean(
              requiredAttrs[String(product.categoryId)]?.length,
            ),
          }),
    })),
    categoryAnalysis,
    categoryCtrAvailable,
    categoryCtrError,
    categoryCtrSummary,
    categoryTrendForecast,
    productAnalysis,
    total: outputRows.length,
    page: filters.page,
    limit: filters.limit,
    totalPages: Math.max(1, Math.ceil(outputRows.length / filters.limit)),
  };
}

async function dashboardResponse(input: DashboardFilters) {
  const started = performance.now();
  const filters = normalizeFilters(input || {});
  filters.bulkIds = [...new Set(filters.bulkIds)].sort((a, b) => a - b);
  const result = filters.exportAll
    ? { value: JSON.stringify(await buildDashboard(filters)), status: "bypass" }
    : await getServerResult({
        namespace: "product-dashboard-json",
        key: `${dateInKyiv()}:${await readLiteSyncedAt()}:${JSON.stringify(filters)}`,
        ttlMs: 15 * 60_000,
        staleMs: filters.view === "products" ? PRODUCT_RESPONSE_STALE_MS : 0,
        maxEntries: 48,
        load: () => runDashboardWork(async () => JSON.stringify(await buildDashboard(filters))),
      });
  const response = JSON.parse(result.value);
  response.syncState = await readSyncState();
  return new NextResponse(JSON.stringify(response), { headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Agromat-Cache": result.status,
    "Server-Timing": `dashboard;dur=${(performance.now() - started).toFixed(1)}`,
  } });
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return dashboardResponse({
      overviewSelection: normalizeOverviewSelection({
        metric: params.get("overviewMetric"),
        segment: params.get("overviewSegment"),
        scope: params.get("overviewScope"),
      }),
      includeAnalytics: params.get("analytics") !== "0",
      overviewFrom: params.get("overviewFrom") || undefined,
      overviewTo: params.get("overviewTo") || undefined,
      view: (params.get("view") || "overview") as DashboardFilters["view"],
      page: Number(params.get("page")) || 1,
      limit: Number(params.get("limit")) || 15,
      search: params.get("search") || "",
      categoryId: params.has("categoryId")
        ? Number(params.get("categoryId"))
        : null,
      brandId: params.has("brandId") ? Number(params.get("brandId")) : null,
      statusId: params.has("statusId") ? Number(params.get("statusId")) : null,
      minPrice: params.has("minPrice") ? Number(params.get("minPrice")) : null,
      maxPrice: params.has("maxPrice") ? Number(params.get("maxPrice")) : null,
      priceType: (params.get("priceType") || "all") as DashboardFilters["priceType"],
      minStock: params.has("minStock") ? Number(params.get("minStock")) : null,
      maxStock: params.has("maxStock") ? Number(params.get("maxStock")) : null,
      productSortKey: normalizeProductSortKey(params.get("productSortKey")),
      productSortDirection: params.get("productSortDirection") === "asc" ? "asc" : "desc",
      productSignal: (params.get("productSignal") ||
        null) as DashboardFilters["productSignal"],
      processingStatus: (params.get("processingStatus") ||
        undefined) as DashboardFilters["processingStatus"],
    });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  return dashboardResponse(body as DashboardFilters);
}
