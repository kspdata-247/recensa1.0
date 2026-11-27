BEGIN;

SELECT set_config('request.jwt.claim.role', 'service_role', true);

DO $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_conn uuid := gen_random_uuid();
  v_other_conn uuid := gen_random_uuid();
  v_existing_case uuid;
  v_count integer;
  v_rejected boolean := false;
BEGIN
  INSERT INTO public.organizations (id, name)
  VALUES
    (v_org, 'Synthetic Enrollment Test'),
    (v_other_org, 'Synthetic Isolation Test');

  INSERT INTO public.accounting_connections (
    id, organization_id, external_company_id, status
  )
  VALUES
    (v_conn, v_org, 'test-' || v_org::text, 'connected'),
    (v_other_conn, v_other_org,
     'test-' || v_other_org::text, 'connected');

  INSERT INTO public.collection_automation_settings (
    organization_id, enabled, activated_at
  )
  VALUES
    (v_org, false, now()),
    (v_other_org, true, now());

  PERFORM public.import_quickbooks_snapshot(
    v_conn,
    '[{"Id":"C1","DisplayName":"Synthetic Customer"}]'::jsonb,
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'Id', ref,
          'DocNumber', ref,
          'CustomerRef', jsonb_build_object('value', 'C1'),
          'CurrencyRef', jsonb_build_object('value', 'USD'),
          'TotalAmt', 100,
          'Balance', balance,
          'DueDate', current_date + days
        )
      )
      FROM (VALUES
        ('ELIGIBLE-A', 100, -30),
        ('ELIGIBLE-B', 100, -10),
        ('PAID', 0, -30),
        ('FUTURE', 100, 10),
        ('DUE-TODAY', 100, 0),
        ('EXISTING', 100, -30),
        ('STALE', 100, -30)
      ) AS fixtures(ref, balance, days)
    )
  );

  PERFORM public.import_quickbooks_snapshot(
    v_other_conn,
    '[{"Id":"C1","DisplayName":"Other Customer"}]'::jsonb,
    jsonb_build_array(
      jsonb_build_object(
        'Id', 'OTHER',
        'DocNumber', 'OTHER',
        'CustomerRef', jsonb_build_object('value', 'C1'),
        'CurrencyRef', jsonb_build_object('value', 'USD'),
        'TotalAmt', 100,
        'Balance', 100,
        'DueDate', current_date - 30
      )
    )
  );

  INSERT INTO public.collection_cases (
    organization_id, invoice_id, status
  )
  SELECT organization_id, id, 'disputed'
  FROM public.invoices
  WHERE organization_id = v_org
    AND invoice_number = 'EXISTING'
  RETURNING id INTO v_existing_case;

  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now() - interval '1 day'
  WHERE connection_id = v_conn
    AND external_invoice_id = 'STALE';

  INSERT INTO public.invoices (
    organization_id, customer_id, invoice_number,
    currency, total_amount, outstanding_amount,
    due_date, status
  )
  SELECT v_org, id, 'UNMAPPED',
    'USD', 100, 100, current_date - 30, 'open'
  FROM public.customers
  WHERE organization_id = v_org;

  IF public.enroll_overdue_collection_cases(v_conn) <> 0 THEN
    RAISE EXCEPTION 'FAIL: Disabled automation enrolled invoices';
  END IF;

  UPDATE public.collection_automation_settings
  SET enabled = true
  WHERE organization_id = v_org;

  UPDATE public.accounting_connections
  SET last_sync_completed_at = now() - interval '2 hours'
  WHERE id = v_conn;

  IF public.enroll_overdue_collection_cases(v_conn) <> 0 THEN
    RAISE EXCEPTION 'FAIL: Stale accounting permitted enrollment';
  END IF;

  UPDATE public.accounting_connections
  SET last_sync_completed_at = now(),
      status = 'disconnected'
  WHERE id = v_conn;

  IF public.enroll_overdue_collection_cases(v_conn) <> 0 THEN
    RAISE EXCEPTION 'FAIL: Disconnected accounting permitted enrollment';
  END IF;

  UPDATE public.accounting_connections
  SET status = 'connected'
  WHERE id = v_conn;

  v_count := public.enroll_overdue_collection_cases(v_conn);

  IF v_count IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FAIL: Expected 2 enrollments, received %', v_count;
  END IF;

  IF (
    SELECT count(*)
    FROM public.collection_cases cc
    JOIN public.invoices i ON i.id = cc.invoice_id
    WHERE cc.organization_id = v_org
      AND i.invoice_number IN ('ELIGIBLE-A', 'ELIGIBLE-B')
      AND cc.status = 'not_contacted'
  ) <> 2 THEN
    RAISE EXCEPTION 'FAIL: Incorrect enrolled cases';
  END IF;

  IF (
    SELECT count(*) FROM public.collection_cases
    WHERE organization_id = v_org
  ) <> 3 THEN
    RAISE EXCEPTION 'FAIL: Unexpected invoices enrolled';
  END IF;

  IF public.enroll_overdue_collection_cases(v_conn) <> 0 THEN
    RAISE EXCEPTION 'FAIL: Repeated enrollment created duplicates';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.collection_cases
    WHERE id = v_existing_case
      AND status = 'disputed'
  ) THEN
    RAISE EXCEPTION 'FAIL: Existing case state changed';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.collection_cases
    WHERE organization_id = v_other_org
  ) THEN
    RAISE EXCEPTION 'FAIL: Cross-organization enrollment';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.invoices
    WHERE organization_id = v_org
      AND outstanding_amount IS DISTINCT FROM
        CASE WHEN invoice_number = 'PAID'
          THEN 0 ELSE 100 END
  ) THEN
    RAISE EXCEPTION 'FAIL: Invoice balance changed';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.collection_message_drafts
    WHERE organization_id IN (v_org, v_other_org)
  ) OR EXISTS (
    SELECT 1 FROM public.collection_message_deliveries
    WHERE organization_id IN (v_org, v_other_org)
  ) THEN
    RAISE EXCEPTION 'FAIL: Enrollment generated communication';
  END IF;

  PERFORM set_config(
    'request.jwt.claim.role', 'authenticated', true
  );

  BEGIN
    PERFORM public.enroll_overdue_collection_cases(v_conn);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Service role required' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Unauthorized enrollment accepted';
  END IF;

  PERFORM set_config(
    'request.jwt.claim.role', 'service_role', true
  );

  IF has_function_privilege(
    'authenticated',
    'public.enroll_overdue_collection_cases(uuid)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.enroll_overdue_collection_cases(uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FAIL: Unsafe function permissions';
  END IF;

  RAISE NOTICE 'PASS: All automatic enrollment assertions';
END;
$test$;

SELECT 'PASS: Automatic enrollment integration tests' AS result;

ROLLBACK;
