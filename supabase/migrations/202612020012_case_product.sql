-- Loan product of a case (e.g. PL, SME, LAP), imported from the lender's legal
-- action sheet and matched to cases by CNR or case number only. Kept outside
-- `data` because it is not court data; drives the analytics "Product" filter.
-- Safe to rerun.

alter table public.court_cases
  add column if not exists product text
    check (product is null or length(trim(product)) between 1 and 60);

create index if not exists court_cases_workspace_product
  on public.court_cases (workspace_id, product)
  where product is not null;
