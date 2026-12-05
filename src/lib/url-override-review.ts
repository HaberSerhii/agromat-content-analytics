// Competitor URLs waiting for a manual match review live in url_overrides with
// review_status = 'pending'. Their prices are collected daily but stay hidden
// from every comparison until a person confirms the match.

export const PENDING_REVIEW_STATUS = "pending";
export const APPROVED_REVIEW_STATUS = "approved";

// True when PostgREST rejects a query because the review_status migration has
// not been applied yet. Callers then fall back to "every URL is approved".
export function isMissingReviewStatusColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return /42703|PGRST204/.test(error.code || "") || /review_status/.test(error.message || "");
}
