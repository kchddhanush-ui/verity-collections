-- How a disposed private complaint (P.C.R.) actually ended, read by the extension
-- (1.11.0+) from the case's final order PDF:
--   disposal_outcome      'converted' (registered as a C.C., still outstanding),
--                         'closed' (dismissed / withdrawn / settled),
--                         'unclear' (order read, wording not recognised) or
--                         'unavailable' (no order PDF, or a scanned order without text)
--   disposal_reason       short label, e.g. 'converted to C.C.', 'withdrawn'
--   disposal_order_date   date of the order that was read (YYYY-MM-DD)
--   disposal_order_phrase the few words of the order that decided the outcome
-- Disposed P.C.R.s without an outcome count as "missing details", so the normal
-- "Fetch missing details" run reads their orders.
-- Safe to rerun. Requires 202612010009_alphanumeric_cnr_establishment.sql.
begin;

create or replace function public.ingest_case_capture(p_token text, p_capture jsonb)
returns jsonb
language plpgsql security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  c capture_connections;
  old court_cases;
  capture_key uuid;
  observed timestamptz;
  cnr_value text;
  clean jsonb := '{}';
  next_data jsonb;
  delta jsonb := '{}';
  field text;
  value jsonb;
  outcome_value text;
  case_key uuid;
  previous case_captures;
begin
  if p_token is null or p_token !~ '^[a-f0-9]{64}$' then
    raise exception 'Connection invalid or expired';
  end if;

  select * into c
  from capture_connections
  where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
    and revoked_at is null
    and expires_at > now()
  for share;

  if c.id is null or not exists (
    select 1 from workspace_members
    where workspace_id = c.workspace_id
      and user_id = c.user_id
  ) then
    raise exception 'Connection invalid or expired';
  end if;

  if p_capture is null
    or jsonb_typeof(p_capture) <> 'object'
    or octet_length(p_capture::text) > 250000
  then
    raise exception 'Invalid capture size';
  end if;

  capture_key := (p_capture->>'id')::uuid;
  observed := (p_capture->>'captured_at')::timestamptz;
  cnr_value := upper(p_capture->>'cnr');

  if capture_key is null
    or observed is null
    or observed > now() + interval '5 minutes'
    or observed < now() - interval '7 days'
    or cnr_value is null
    or cnr_value !~ '^[A-Z]{4}[A-Z0-9]{2}[0-9]{10}$'
  then
    raise exception 'Invalid case identity or capture time';
  end if;

  if p_capture->>'source_url' is distinct from
    'https://services.ecourts.gov.in/ecourtindia_v6/?p=casestatus/index'
  then
    raise exception 'Unsupported source';
  end if;

  if p_capture->>'parser_version' is null
    or p_capture->>'parser_version' not in ('1.0.0', '1.1.0')
  then
    raise exception 'Unsupported parser version';
  end if;

  if jsonb_typeof(p_capture->'data') is distinct from 'object' then
    raise exception 'Case data required';
  end if;

  foreach field in array array[
    'case_type',
    'filing_number',
    'filing_date',
    'registration_number',
    'registration_date',
    'first_hearing_date',
    'next_hearing_date',
    'case_stage',
    'court',
    'court_number_judge',
    'case_status',
    'decision_date',
    'disposal_date',
    'nature_of_disposal',
    'disposal_outcome',
    'disposal_reason',
    'disposal_order_date',
    'disposal_order_phrase',
    'petitioners',
    'respondents',
    'acts',
    'processes',
    'history',
    'orders'
  ]
  loop
    value := p_capture->'data'->field;

    if field in (
      'petitioners', 'respondents', 'acts',
      'processes', 'history', 'orders'
    ) then
      if value is not null and jsonb_typeof(value) <> 'array' then
        raise exception 'Invalid array field %', field;
      end if;

      if jsonb_typeof(value) = 'array'
        and jsonb_array_length(value) > 0
      then
        clean := clean || jsonb_build_object(field, value);
      end if;
    else
      if value is not null
        and jsonb_typeof(value) not in ('string', 'null')
      then
        raise exception 'Invalid text field %', field;
      end if;

      if jsonb_typeof(value) = 'string'
        and length(trim(value #>> '{}')) > 0
        and value #>> '{}' <> '-'
      then
        if length(value #>> '{}') > 2000 then
          raise exception 'Field too long';
        end if;

        clean := clean || jsonb_build_object(
          field, trim(value #>> '{}')
        );
      end if;
    end if;
  end loop;

  if clean ? 'disposal_outcome' and (
    clean->>'disposal_outcome' not in ('converted', 'closed', 'unclear', 'unavailable')
    or length(coalesce(clean->>'disposal_reason', '')) > 120
    or length(coalesce(clean->>'disposal_order_phrase', '')) > 200
    or coalesce(clean->>'disposal_order_date', '2000-01-01') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  ) then
    raise exception 'Invalid order outcome';
  end if;

  if not clean ? 'registration_number'
    or not clean ? 'court'
    or (not clean ? 'case_stage' and not clean ? 'case_status')
  then
    raise exception 'Incomplete case detail page';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(c.workspace_id::text || cnr_value, 0)
  );

  select * into previous
  from case_captures
  where id = capture_key;

  if previous.id is not null then
    if previous.connection_id <> c.id then
      raise exception 'Capture identity conflict';
    end if;

    return jsonb_build_object(
      'status', previous.outcome,
      'case_id', previous.case_id,
      'duplicate', true
    );
  end if;

  select * into old
  from court_cases
  where workspace_id = c.workspace_id
    and cnr = cnr_value
  for update;

  if old.id is null then
    next_data := clean;
    outcome_value := 'created';

    insert into court_cases(
      workspace_id, cnr, data,
      last_checked_at, latest_capture_at
    )
    values (
      c.workspace_id, cnr_value, clean,
      now(), observed
    )
    returning id into case_key;
  else
    case_key := old.id;

    if observed < old.latest_capture_at then
      outcome_value := 'stale';
      next_data := old.data;
    else
      next_data := old.data || clean;

      if clean->>'case_status' = 'Disposed'
        and not clean ? 'next_hearing_date'
      then
        next_data := next_data - 'next_hearing_date';
      end if;

      -- A case that is no longer disposed (restored) must not keep an old outcome.
      if clean ? 'case_status' and clean->>'case_status' <> 'Disposed' then
        next_data := next_data - 'disposal_outcome' - 'disposal_reason'
          - 'disposal_order_date' - 'disposal_order_phrase';
      end if;

      outcome_value := case
        when next_data = old.data then 'unchanged'
        else 'updated'
      end;

      update court_cases
      set data = next_data,
          last_checked_at = now(),
          latest_capture_at = observed,
          updated_at = case
            when outcome_value = 'updated' then now()
            else updated_at
          end
      where id = case_key;
    end if;
  end if;

  insert into case_captures(
    id, case_id, workspace_id, connection_id,
    captured_by, captured_at, source_url,
    snapshot, parser_version, outcome
  )
  values (
    capture_key, case_key, c.workspace_id, c.id,
    c.user_id, observed, p_capture->>'source_url',
    clean, p_capture->>'parser_version', outcome_value
  );

  if outcome_value in ('created', 'updated') then
    for field in
      select jsonb_object_keys(coalesce(old.data, '{}') || next_data)
    loop
      if (old.data->field) is distinct from (next_data->field) then
        delta := delta || jsonb_build_object(
          field,
          jsonb_build_object(
            'old', old.data->field,
            'new', next_data->field
          )
        );
      end if;
    end loop;

    insert into case_audit(
      workspace_id, case_id, capture_id,
      actor_id, action, changes
    )
    values (
      c.workspace_id, case_key, capture_key,
      c.user_id, outcome_value, delta
    );
  end if;

  return jsonb_build_object(
    'status', outcome_value,
    'case_id', case_key
  );
end;
$function$;

create or replace function public.get_case_capture_coverage(p_token text, p_cnrs jsonb)
returns jsonb
language plpgsql stable security definer
set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  c capture_connections;
  result jsonb;
begin
  if p_token is null or p_token !~ '^[a-f0-9]{64}$' then
    raise exception 'Connection invalid or expired';
  end if;

  select * into c
  from capture_connections
  where token_hash = encode(
    extensions.digest(p_token, 'sha256'), 'hex'
  )
    and revoked_at is null
    and expires_at > now();

  if c.id is null or not exists (
    select 1 from workspace_members
    where workspace_id = c.workspace_id
      and user_id = c.user_id
  ) then
    raise exception 'Connection invalid or expired';
  end if;

  if p_cnrs is null
    or jsonb_typeof(p_cnrs) <> 'array'
    or octet_length(p_cnrs::text) > 50000
  then
    raise exception 'Invalid case list';
  end if;

  if jsonb_array_length(p_cnrs) > 2000 then
    raise exception 'Too many cases';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_cnrs) e
    where jsonb_typeof(e) <> 'string'
      or (e #>> '{}') !~ '^[A-Z]{4}[A-Z0-9]{2}[0-9]{10}$'
  ) then
    raise exception 'Invalid case identity';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'cnr', requested.cnr,
        'has_details', exists (
          select 1 from court_cases d
          where d.workspace_id = c.workspace_id
            and d.cnr = requested.cnr
            -- A disposed private complaint is complete only once its final
            -- order has been read.
            and not (
              d.data->>'case_status' = 'Disposed'
              and d.data->>'case_type' ~* '^\s*P\.?\s*C\.?\s*R'
              and not d.data ? 'disposal_outcome'
            )
        )
      )
      order by requested.position
    ),
    '[]'::jsonb
  )
  into result
  from (
    select value as cnr, min(ordinality) as position
    from jsonb_array_elements_text(p_cnrs) with ordinality
    group by value
  ) requested;

  return result;
end;
$function$;

commit;
