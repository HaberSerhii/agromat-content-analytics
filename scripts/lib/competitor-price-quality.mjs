const IN_STOCK_RE = /instock|in\s*stock|є\s+в\s+наявності|в\s+наявності|в\s+наличии|наявний|доступний/i;
const OUT_OF_STOCK_RE = /out\s*of\s*stock|outofstock|немає|нет\s+в\s+наличии|відсут|закінчив/i;
const PRICE_UNAVAILABLE_RE = /ціна\s+(?:відсутня|не\s+вказана)|цена\s+(?:отсутствует|не\s+указана)/i;

const BRAND_ALIASES = new Map([
  ["groheag", "grohe"],
  ["hansgrohegroup", "hansgrohe"],
  ["ampm", "ampm"],
  ["villeroybosch", "villeroyboch"],
  ["villeroyanboch", "villeroyboch"],
  ["vileroybosch", "villeroyboch"],
]);

const BRAND_NOISE_TOKENS = new Set([
  "ag", "co", "gmbh", "inc", "kg", "llc", "ltd", "sa", "se", "sl", "sp",
  "company", "group", "international", "sales", "armaturen", "rubinetteria",
  "germany", "italy", "poland", "switzerland",
  "германия", "италия", "польша", "швейцария",
  "німеччина", "італія", "польща", "швейцарія",
]);

export function normalizeBrand(value) {
  const key = String(value || "").toLowerCase().replace(/[^a-zа-яіїєґ0-9]+/gi, "");
  return BRAND_ALIASES.get(key) || key;
}

export function brandsMatch(expected, found) {
  const a = normalizeBrand(expected);
  const b = normalizeBrand(found);
  if (!a || !b) return false;
  if (a === b) return true;
  const expectedTokens = brandTokens(expected);
  const foundTokens = brandTokens(found);
  return expectedTokens.some((token) => foundTokens.includes(token));
}

function brandTokens(value) {
  return String(value || "").toLowerCase().split(/[^a-zа-яіїєґ0-9]+/i)
    .map(normalizeBrand)
    .filter((token) => token.length >= 3 && !BRAND_NOISE_TOKENS.has(token));
}

export function brandAppearsInText(expected, text) {
  const tokens = brandTokens(expected);
  const normalizedText = normalizeBrand(text);
  return tokens.length > 0 && tokens.some((token) => normalizedText.includes(token));
}

export function isInStockStatus(status) {
  const value = String(status || "");
  return !PRICE_UNAVAILABLE_RE.test(value) && !OUT_OF_STOCK_RE.test(value) && IN_STOCK_RE.test(value);
}

export function isOutOfStockStatus(status) {
  const value = String(status || "");
  return !PRICE_UNAVAILABLE_RE.test(value) && OUT_OF_STOCK_RE.test(value);
}

export function priceForSnapshot(price, status) {
  return isInStockStatus(status) && Number(price) > 0 ? Number(price) : null;
}

export function matchConfidence(expectedBrand, foundBrand, current = "exact", sourceText = "") {
  if (!expectedBrand) return current;
  if (!foundBrand && brandAppearsInText(expectedBrand, sourceText)) return current;
  if (!foundBrand) return "partial";
  if (!brandsMatch(expectedBrand, foundBrand)) return "rejected";
  return current;
}

export function snapshotQualityIssue(previousRows, currentRows) {
  if (currentRows.length < 100) return null;
  const currentOut = currentRows.filter((row) => isOutOfStockStatus(row.status)).length;
  const currentRate = currentOut / currentRows.length;
  if (currentRate >= 0.8) {
    return `out_of_stock spike: ${currentOut}/${currentRows.length} (${Math.round(currentRate * 100)}%)`;
  }
  if (previousRows.length < 100) return null;
  const previousOut = previousRows.filter((row) => isOutOfStockStatus(row.status)).length;
  const previousRate = previousOut / previousRows.length;
  const allowedRate = Math.max(previousRate + 0.15, previousRate * 1.8);
  return currentRate > allowedRate
    ? `out_of_stock spike: ${Math.round(previousRate * 100)}% -> ${Math.round(currentRate * 100)}%`
    : null;
}

const FETCH_FAILED_RE = /^(?:error:|http_\d{3}\b|parse_error)/i;
const SITE_BLOCK_RE = /(?:^|:)http_(?:403|429|503)\b/i;

// A 403/429/503 answer means the site refuses this computer, not that one
// product page is broken.
export function isSiteBlockStatus(status) {
  return SITE_BLOCK_RE.test(String(status || ""));
}

// A pass where most pages failed to load (site block, network outage) is not a
// real price snapshot: publishing it would replace yesterday's prices with
// empty cells and report the run as successful.
export function failedRunIssue(rows, { minRows = 20, maxFailedRate = 0.5 } = {}) {
  if (rows.length < minRows) return null;
  const reasons = new Map();
  for (const row of rows) {
    if (row.price != null || !FETCH_FAILED_RE.test(String(row.status || ""))) continue;
    const reason = String(row.status).replace(/^error:/i, "").slice(0, 40);
    reasons.set(reason, (reasons.get(reason) || 0) + 1);
  }
  const failed = [...reasons.values()].reduce((sum, count) => sum + count, 0);
  const rate = failed / rows.length;
  if (rate <= maxFailedRate) return null;
  const [topReason] = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
  return `fetch failures: ${failed}/${rows.length} (${Math.round(rate * 100)}%), mostly ${topReason}`;
}
