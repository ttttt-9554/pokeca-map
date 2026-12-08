-- External editor and card editor use the same schedule overrides.
-- Write both existing tables atomically, with their existing developer RLS.
CREATE OR REPLACE FUNCTION public.lottery_save_external_schedule_v1(p_external jsonb,p_schedule jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $$
DECLARE
  ext public.lottery_external_event_overrides%ROWTYPE;
  card public.lottery_card_overrides%ROWTYPE;
  fields text[];
  allowed CONSTANT text[] := ARRAY['result_announcement_date','result_announcement_time','purchase_start_date','purchase_start_time','purchase_end_date','purchase_end_time'];
BEGIN
  IF auth.uid() IS DISTINCT FROM '0ba965da-445b-4055-8d8d-ead585fa0d09'::uuid THEN
    RAISE EXCEPTION 'Developer access required' USING ERRCODE='42501';
  END IF;
  IF jsonb_typeof(p_external) IS DISTINCT FROM 'object' OR jsonb_typeof(p_schedule) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid external schedule payload' USING ERRCODE='22023';
  END IF;
  SELECT array_agg(key ORDER BY key) INTO fields FROM jsonb_object_keys(p_schedule) AS k(key);
  IF fields IS NULL OR NOT (fields <@ allowed) THEN
    RAISE EXCEPTION 'Invalid schedule fields' USING ERRCODE='22023';
  END IF;
  ext := jsonb_populate_record(NULL::public.lottery_external_event_overrides,p_external);
  IF ext.event_url IS NULL OR ext.event_url ~* '^https?://([^/]+[.])?livepocket[.]jp(/|$)' THEN
    RAISE EXCEPTION 'Invalid external lottery URL' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.lottery_external_event_overrides AS e
    (event_url,state,event_title,store_name,prefecture,stores,review_category,product_type,application_start_at,application_end_at,exclusion_reason)
  VALUES
    (ext.event_url,ext.state,ext.event_title,ext.store_name,ext.prefecture,ext.stores,ext.review_category,ext.product_type,ext.application_start_at,ext.application_end_at,ext.exclusion_reason)
  ON CONFLICT(event_url) DO UPDATE SET
    state=excluded.state,event_title=excluded.event_title,store_name=excluded.store_name,
    prefecture=excluded.prefecture,stores=excluded.stores,review_category=excluded.review_category,
    product_type=excluded.product_type,application_start_at=excluded.application_start_at,
    application_end_at=excluded.application_end_at,exclusion_reason=excluded.exclusion_reason
  RETURNING * INTO ext;
  INSERT INTO public.lottery_card_overrides AS c
    (event_url,edited_fields,updated_by,updated_at,result_announcement_date,result_announcement_time,purchase_start_date,purchase_start_time,purchase_end_date,purchase_end_time)
  VALUES
    (ext.event_url,fields,auth.uid(),now(),(p_schedule->>'result_announcement_date')::date,(p_schedule->>'result_announcement_time')::time,
     (p_schedule->>'purchase_start_date')::date,(p_schedule->>'purchase_start_time')::time,(p_schedule->>'purchase_end_date')::date,(p_schedule->>'purchase_end_time')::time)
  ON CONFLICT(event_url) DO UPDATE SET
    edited_fields=ARRAY(SELECT DISTINCT k FROM unnest(c.edited_fields || excluded.edited_fields) AS u(k) ORDER BY k),
    updated_by=auth.uid(),updated_at=now(),
    result_announcement_date=CASE WHEN p_schedule ? 'result_announcement_date' THEN excluded.result_announcement_date ELSE c.result_announcement_date END,
    result_announcement_time=CASE WHEN p_schedule ? 'result_announcement_time' THEN excluded.result_announcement_time ELSE c.result_announcement_time END,
    purchase_start_date=CASE WHEN p_schedule ? 'purchase_start_date' THEN excluded.purchase_start_date ELSE c.purchase_start_date END,
    purchase_start_time=CASE WHEN p_schedule ? 'purchase_start_time' THEN excluded.purchase_start_time ELSE c.purchase_start_time END,
    purchase_end_date=CASE WHEN p_schedule ? 'purchase_end_date' THEN excluded.purchase_end_date ELSE c.purchase_end_date END,
    purchase_end_time=CASE WHEN p_schedule ? 'purchase_end_time' THEN excluded.purchase_end_time ELSE c.purchase_end_time END
  RETURNING * INTO card;
  RETURN jsonb_build_object('external',to_jsonb(ext),'card',to_jsonb(card));
END;
$$;
REVOKE ALL ON FUNCTION public.lottery_save_external_schedule_v1(jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.lottery_save_external_schedule_v1(jsonb,jsonb) TO authenticated;
