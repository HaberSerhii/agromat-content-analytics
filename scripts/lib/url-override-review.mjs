// Competitor URLs waiting for a manual match review (url_overrides.review_status
// = 'pending'). Their prices are still collected, but every snapshot is held at
// confidence 'partial' so the price stays out of comparisons until confirmed.

export const PENDING_REVIEW_STATUS = "pending";

export function isMissingReviewStatusColumn(error) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  return /42703|PGRST204/.test(text) || /review_status/.test(text);
}

// Reads one page of url_overrides for a competitor. Works before the
// review_status migration is applied: then every URL counts as approved.
export async function selectUrlOverridePage(db, competitorId, from, to) {
  const page = (columns) => db
    .from("url_overrides")
    .select(columns)
    .eq("competitor_id", competitorId)
    .order("product_id", { ascending: true })
    .range(from, to);
  let { data, error } = await page("product_id, url, review_status");
  if (error && isMissingReviewStatusColumn(error)) {
    ({ data, error } = await page("product_id, url"));
  }
  if (error) throw new Error(`url_overrides: ${error.message}`);
  return (data || []).map((row) => ({
    product_id: row.product_id,
    url: row.url,
    pending: row.review_status === PENDING_REVIEW_STATUS,
  }));
}

// A pending URL can never produce an 'exact' snapshot. Weaker results
// ('partial', 'rejected', 'none') are kept as they are.
export function reviewedConfidence(confidence, pending) {
  return pending && confidence === "exact" ? "partial" : confidence;
}
