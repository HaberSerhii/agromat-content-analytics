import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { isDashboardRequest } from "@/lib/dashboard-auth";
import {
  competitorBrandAppearsInText,
  competitorBrandsMatch,
  evaluateCompetitorPrice,
} from "@/lib/competitor-price-quality";
import { isMissingReviewStatusColumn, PENDING_REVIEW_STATUS } from "@/lib/url-override-review";

export const dynamic = "force-dynamic";
// Reparse can hit Cloudflare-protected sites; allow up to 30s before timeout.
export const maxDuration = 30;

interface ReparseBody {
  product_id?: number;
  competitor_id?: number;
  snapshot_date?: string | null;
}

// True when the URL of this product at this competitor still waits for a
// manual match review. Such a price is refreshed but never published.
async function isPendingReview(productId: number, competitorId: number): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from("url_overrides")
    .select("review_status")
    .eq("product_id", productId)
    .eq("competitor_id", competitorId)
    .maybeSingle();
  if (error) {
    if (isMissingReviewStatusColumn(error)) return false;
    throw new Error(error.message);
  }
  return (data as { review_status?: string | null } | null)?.review_status === PENDING_REVIEW_STATUS;
}

function decodeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#160;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function stripTags(s: string): string {
  return decodeHtml(s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function normalizePrice(value: unknown): number | null {
  if (value == null) return null;
  const raw = stripTags(String(value)).match(/\d[\d\s.,]{0,14}/)?.[0] || "";
  const n = Number.parseFloat(raw.replace(/\s/g, "").replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function normalizeStatus(value: unknown): string {
  const s = String(value || "").toLowerCase();
  if (/outofstock|немає|нет\s+в\s+наличии|відсут|закінчив/.test(s)) return "Немає в наявності";
  if (/preorder|очіку|ожида|під\s*замов|под\s*заказ/.test(s)) return "Під замовлення";
  if (/instock|наяв|налич|купити|купить|в\s+корзин/.test(s)) return "Є в наявності";
  return "unknown";
}

interface SimpleParseResult {
  price: number | null;
  status: string;
  foundBrand: string | null;
}

function tagAttribute(tag: string, name: string): string | null {
  return tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1] || null;
}

function parseScopedAvailability(html: string): string {
  const schemaTag = html.match(/<(?:meta|link)\b[^>]*\bitemprop=["']availability["'][^>]*>/i)?.[0];
  if (schemaTag) {
    const status = normalizeStatus(tagAttribute(schemaTag, "content") || tagAttribute(schemaTag, "href"));
    if (status !== "unknown") return status;
  }
  const productStatus = html.match(/<[^>]+class=["'][^"']*\bisCount\b[^"']*["'][^>]*>([\s\S]{0,120}?)<\/[^>]+>/i);
  return normalizeStatus(productStatus?.[1]);
}

function parseJsonLd(html: string): SimpleParseResult | null {
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const parsed = JSON.parse(decodeHtml(m[1]).trim());
      const stack = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (stack.length) {
        const item = stack.shift();
        if (!item || typeof item !== "object") continue;
        const node = item as Record<string, unknown>;
        if (Array.isArray(node["@graph"])) stack.push(...node["@graph"]);
        if (Array.isArray(node.offers)) stack.push(...node.offers);
        const offer = node.offers && !Array.isArray(node.offers) ? node.offers as Record<string, unknown> : node;
        const price = normalizePrice(offer.price ?? offer.lowPrice ?? offer.highPrice);
        const availability = String(offer.availability ?? node.availability ?? "");
        if (!price && !availability) continue;
        const brand = node.brand as { name?: string } | string | undefined;
        return {
          price,
          status: normalizeStatus(availability),
          foundBrand: typeof brand === "string" ? brand : brand?.name ?? null,
        };
      }
    } catch {
      // ignore malformed chunks
    }
  }
  return null;
}

function parseSimplePrice(adapter: string, html: string): SimpleParseResult | null {
  if (adapter === "plitka") {
    const jsonLd = parseJsonLd(html);
    if (jsonLd?.price || jsonLd?.status === "Немає в наявності") return jsonLd;
    const m = html.match(/class=["'][^"']*(?:now-price|one-prod-list-price)[^"']*["'][^>]*>([\s\S]{0,180}?)<\/[^>]+>/i);
    const price = normalizePrice(m?.[1]);
    return price ? { price, status: "unknown", foundBrand: null } : null;
  }
  if (adapter === "leoceramika") {
    const jsonLd = parseJsonLd(html);
    const meta = html.match(/<meta[^>]+itemprop=["']price["'][^>]+content=["']([^"']+)["'][^>]*>/i);
    const sitePrice = html.match(/id=["']site_price["'][^>]*>([\s\S]{0,80}?)<\/span>/i);
    const price = normalizePrice(meta?.[1]) || normalizePrice(sitePrice?.[1]) || jsonLd?.price || null;
    const scopedStatus = parseScopedAvailability(html);
    const status = scopedStatus !== "unknown" ? scopedStatus : jsonLd?.status || "unknown";
    return price || status === "Немає в наявності"
      ? { price, status, foundBrand: jsonLd?.foundBrand || null }
      : null;
  }
  return null;
}

function canonicalSimpleAdapter(adapter: string | undefined): "plitka" | "leoceramika" | null {
  if (adapter === "plitka" || adapter === "plitka.ua") return "plitka";
  if (adapter === "leoceramika" || adapter === "leo-ceramika" || adapter === "leoceramika.com") return "leoceramika";
  return null;
}

async function reparseSimple(body: ReparseBody, adapter: string) {
  if (!body.product_id || !body.competitor_id) {
    return NextResponse.json({ ok: false, error: "missing_product_or_competitor" }, { status: 400 });
  }

  const db = getSupabase();
  const pendingReview = await isPendingReview(body.product_id, body.competitor_id);
  const [{ data: override, error: urlErr }, { data: product, error: productErr }] = await Promise.all([
    db.from("url_overrides")
      .select("url")
      .eq("product_id", body.product_id)
      .eq("competitor_id", body.competitor_id)
      .maybeSingle(),
    db.from("products")
      .select("brand")
      .eq("id", body.product_id)
      .maybeSingle(),
  ]);
  if (urlErr) return NextResponse.json({ ok: false, error: urlErr.message }, { status: 500 });
  if (productErr) return NextResponse.json({ ok: false, error: productErr.message }, { status: 500 });
  if (!override?.url) return NextResponse.json({ ok: false, error: "url_not_found" }, { status: 404 });

  const resp = await fetch(override.url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "uk-UA,uk;q=0.9,en;q=0.8",
    },
    signal: AbortSignal.timeout(25_000),
  });
  const html = await resp.text();
  const parsed = resp.ok ? parseSimplePrice(adapter, html) : null;
  const snapshotDate = body.snapshot_date || new Date().toISOString().slice(0, 10);
  const expectedBrand = (product?.brand as string | null | undefined) ?? null;
  const foundBrand = parsed?.foundBrand
    || (competitorBrandAppearsInText(expectedBrand, resp.url || override.url) ? expectedBrand : null);
  const matchedConfidence = !parsed?.price
    ? "none"
    : expectedBrand && !foundBrand
      ? "partial"
      : expectedBrand && !competitorBrandsMatch(expectedBrand, foundBrand)
        ? "rejected"
        : "exact";
  const confidence = pendingReview && matchedConfidence === "exact" ? "partial" : matchedConfidence;
  const evaluated = evaluateCompetitorPrice({
    observedPrice: parsed?.price ?? null,
    status: parsed?.status ?? (resp.ok ? "parse_error" : `http_${resp.status}`),
    confidence,
    expectedBrand,
    foundBrand,
  });

  if (evaluated.reviewReason === "parse_error" || evaluated.reviewReason === "availability_unknown") {
    await db.from("parse_errors").insert({
      product_id: body.product_id,
      competitor_id: body.competitor_id,
      reason: evaluated.reviewReason,
      snapshot_date: snapshotDate,
    });
    return NextResponse.json({
      ok: true,
      price: null,
      observed_price: parsed?.price ?? null,
      status: parsed?.status ?? (resp.ok ? "parse_error" : `http_${resp.status}`),
      confidence,
      found_brand: foundBrand,
      review_reason: evaluated.reviewReason,
      found_url: resp.url || override.url,
      preserved_previous: true,
    });
  }

  const row = {
    product_id: body.product_id,
    competitor_id: body.competitor_id,
    price: evaluated.price,
    status: parsed?.status ?? (resp.ok ? "parse_error" : `http_${resp.status}`),
    found_url: resp.url || override.url,
    snapshot_date: snapshotDate,
    confidence,
    found_brand: foundBrand,
    url_approved: false,
  };

  const { error } = await db.from("price_snapshots").insert(row);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  return NextResponse.json({
    ok: true,
    price: row.price,
    observed_price: parsed?.price ?? null,
    status: row.status,
    confidence,
    found_brand: row.found_brand,
    review_reason: pendingReview ? "pending_review" : evaluated.reviewReason,
    found_url: row.found_url,
  });
}

// Forwards a "refresh this product's price on this competitor" request to the
// legacy Flask parser (Agromat_Parcer), which owns the curl_cffi scrapers.
// Same JSON contract as Flask's POST /api/reparse — see app.py line ~575.
export async function POST(request: Request) {
  if (!isDashboardRequest(request)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const base = process.env.PARCER_INTERNAL_URL || "http://127.0.0.1:8080";

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const reparseBody = body as ReparseBody;
  if (reparseBody.competitor_id) {
    const db = getSupabase();
    const { data: competitor } = await db
      .from("competitors")
      .select("adapter_name")
      .eq("id", reparseBody.competitor_id)
      .maybeSingle();
    const adapter = canonicalSimpleAdapter(competitor?.adapter_name as string | undefined);
    if (adapter) {
      try {
        return await reparseSimple(reparseBody, adapter);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "unknown";
        return NextResponse.json({ ok: false, error: `simple:${msg.slice(0, 120)}` }, { status: 502 });
      }
    }
  }

  try {
    const resp = await fetch(`${base}/api/reparse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // Flask + curl_cffi can take 10–20s per Cloudflare site.
      signal: AbortSignal.timeout(28_000),
    });
    const json = await resp.json().catch(() => ({ ok: false, error: "bad_upstream_response" }));
    if (
      resp.ok && json?.ok !== false && reparseBody.product_id && reparseBody.competitor_id
      && await isPendingReview(reparseBody.product_id, reparseBody.competitor_id)
    ) {
      return NextResponse.json({ ...json, price: null, review_reason: "pending_review" }, { status: resp.status });
    }
    return NextResponse.json(json, { status: resp.status });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "unknown";
    return NextResponse.json({ ok: false, error: `proxy:${msg.slice(0, 120)}` }, { status: 502 });
  }
}
