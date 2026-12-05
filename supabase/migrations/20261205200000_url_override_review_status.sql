-- Competitor URLs that still wait for a manual match review.
-- 'approved' keeps the existing behaviour for every current row.
-- 'pending' URLs are still refreshed daily, but their snapshots are written
-- with confidence 'partial' so the price stays out of every comparison until
-- a person confirms the match on the dashboard.

alter table public.url_overrides
  add column if not exists review_status text not null default 'approved';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'url_overrides_review_status_check'
  ) then
    alter table public.url_overrides
      add constraint url_overrides_review_status_check
      check (review_status in ('approved', 'pending'));
  end if;
end $$;

create index if not exists idx_url_overrides_pending
  on public.url_overrides (competitor_id, product_id)
  where review_status = 'pending';
