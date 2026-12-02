-- A CNR is state (2 letters) + district (2 letters) + establishment code
-- (2 characters, which can be letters, e.g. KABC0C for the Additional Chief
-- Metropolitan Magistrates, Mayo Hall, Bengaluru) + 6-digit number + 4-digit
-- year. The old pattern required 12 digits after the first four letters and
-- rejected every case from such courts.
alter table court_cases drop constraint if exists court_cases_cnr_check;
alter table court_cases add constraint court_cases_cnr_check check (cnr ~ '^[A-Z]{4}[A-Z0-9]{2}[0-9]{10}$');
alter table case_listings drop constraint if exists case_listings_cnr_check;
alter table case_listings add constraint case_listings_cnr_check check (cnr ~ '^[A-Z]{4}[A-Z0-9]{2}[0-9]{10}$');

do $$
declare f record; def text;
begin
  for f in
    select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
      and p.proname in ('ingest_search_capture', 'ingest_case_capture', 'get_case_capture_coverage')
  loop
    def := pg_get_functiondef(f.oid);
    if position('[A-Z]{4}[0-9]{12}' in def) > 0 then
      execute replace(def, '[A-Z]{4}[0-9]{12}', '[A-Z]{4}[A-Z0-9]{2}[0-9]{10}');
    end if;
  end loop;
end $$;
