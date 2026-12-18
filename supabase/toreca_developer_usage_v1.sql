-- Developer-only Supabase usage gauges, no secrets or private row contents.
-- Free reference quotas are guidance, not billed monthly usage.
CREATE OR REPLACE FUNCTION public.toreca_developer_usage_v1()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  result jsonb;
  cutoff CONSTANT timestamptz := pg_catalog.statement_timestamp() - interval '24 hours';
  batch_size CONSTANT integer := 512;
  last_id bigint := 9223372036854775807;
  batch record;
  runs_24h bigint := 0;
  failures_24h bigint := 0;
BEGIN
  IF (SELECT auth.uid()) IS DISTINCT FROM
      '0ba965da-445b-4055-8d8d-ead585fa0d09'::uuid
     OR (SELECT auth.jwt()->>'role') IS DISTINCT FROM 'authenticated'
  THEN
    RAISE EXCEPTION 'Developer access required' USING ERRCODE='42501';
  END IF;

  -- pg_cron indexes runid, not start_time. Walk that index backwards in
  -- batches. Do not cap the number of runs or scan all historical rows twice.
  LOOP
    SELECT pg_catalog.min(r.runid) AS first_id,
           pg_catalog.max(r.start_time) AS newest_start,
           pg_catalog.count(*) AS n,
           pg_catalog.count(*) FILTER (WHERE r.start_time >= cutoff) AS runs,
           pg_catalog.count(*) FILTER (WHERE r.start_time >= cutoff AND r.status='failed') AS failures
    INTO batch
    FROM (
      SELECT d.runid, d.start_time, d.status
      FROM cron.job_run_details d
      WHERE d.runid <= last_id
      ORDER BY d.runid DESC
      LIMIT batch_size
    ) r;
    runs_24h := runs_24h + batch.runs;
    failures_24h := failures_24h + batch.failures;
    -- IDs are allocated before jobs start. Allow for concurrent starts
    -- by reading until a whole batch predates the cutoff by at least an hour.
    EXIT WHEN batch.n < batch_size OR batch.newest_start < cutoff - interval '1 hour';
    last_id := batch.first_id - 1;

    -- Leave headroom under the API's 8s timeout for the other gauges.
    -- Null distinguishes an incomplete count from an actual zero.
    IF pg_catalog.clock_timestamp() >= pg_catalog.statement_timestamp() + interval '4 seconds' THEN
      runs_24h := NULL;
      failures_24h := NULL;
      EXIT;
    END IF;
  END LOOP;

  SELECT pg_catalog.jsonb_build_object(
    'schema_version',1,
    'observed_at',pg_catalog.clock_timestamp(),
    'database_bytes',pg_catalog.pg_database_size(pg_catalog.current_database()),
    'database_free_reference_bytes',500000000,
    'storage_bytes',coalesce((
      SELECT pg_catalog.sum(
        CASE WHEN coalesce(o.metadata->>'size','') ~ '^[0-9]{1,18}$'
          THEN (o.metadata->>'size')::bigint ELSE 0::bigint END
      ) FROM storage.objects o
    ),0),
    'storage_free_reference_bytes',1000000000,
    'storage_objects',(SELECT pg_catalog.count(*) FROM storage.objects),
    'storage_buckets',(SELECT pg_catalog.count(*) FROM storage.buckets),
    'auth_users',(SELECT pg_catalog.count(*) FROM auth.users),
    'auth_signed_in_30d',(SELECT pg_catalog.count(*) FROM auth.users
       WHERE last_sign_in_at>=pg_catalog.now()-interval '30 days'),
    'connections',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity
       WHERE datname=pg_catalog.current_database()),
    'max_connections',pg_catalog.current_setting('max_connections')::integer,
    'cron_jobs',(SELECT pg_catalog.count(*) FROM cron.job),
    'cron_active',(SELECT pg_catalog.count(*) FROM cron.job WHERE active),
    'cron_runs_24h',runs_24h,
    'cron_failed_24h',failures_24h,
    'top_tables',coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'name',t.schema_name||'.'||t.table_name,
        'bytes',t.bytes,
        'approx_rows',t.approx_rows
      ) ORDER BY t.bytes DESC,t.schema_name,t.table_name)
      FROM (
        SELECT n.nspname::text AS schema_name,c.relname::text AS table_name,
          pg_catalog.pg_total_relation_size(c.oid) AS bytes,
          CASE WHEN c.reltuples>=0 THEN c.reltuples::bigint ELSE NULL END AS approx_rows
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','private') AND c.relkind='r'
        ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC,n.nspname,c.relname
        LIMIT 8
      ) t
    ),'[]'::jsonb)
  ) INTO result;
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.toreca_developer_usage_v1() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.toreca_developer_usage_v1() TO authenticated;
