BEGIN;

DO $test$
DECLARE
  test_user uuid := gen_random_uuid();
  test_org uuid := gen_random_uuid();
  test_customer uuid := gen_random_uuid();
  test_invoice uuid := gen_random_uuid();
  test_case uuid := gen_random_uuid();
  test_commitment uuid := gen_random_uuid();
  returned_case uuid;
  audit_count integer;
  duplicate_rejected boolean := false;
  unauthorized_rejected boolean := false;
BEGIN
  -- Isolated test identity and organization.
  INSERT INTO auth.users (id, aud, role)
  VALUES (test_user, 'authenticated', 'authenticated');

  INSERT INTO public.organizations (id, name)
  VALUES (test_org, 'Recensa Rollback Test');

  INSERT INTO public.organization_members
    (organization_id, user_id, role)
  VALUES (test_org, test_user, 'owner');

  INSERT INTO public.customers
    (id, organization_id, name)
  VALUES (test_customer, test_org, 'Rollback Test Customer');

  INSERT INTO public.invoices (
    id, organization_id, customer_id,
    invoice_number, currency, total_amount,
    outstanding_amount, due_date, status
  )
  VALUES (
    test_invoice, test_org, test_customer,
    'ROLLBACK-' || substr(test_invoice::text, 1, 8),
    'USD', 250, 0, current_date, 'paid'
  );

  INSERT INTO public.collection_cases
    (id, organization_id, invoice_id, status)
  VALUES (test_case, test_org, test_invoice, 'resolved');

  INSERT INTO public.payment_commitments (
    id, organization_id, case_id, amount,
    currency, promised_date, status
  )
  VALUES (
    test_commitment, test_org, test_case,
    250, 'USD', current_date, 'pending'
  );

  PERFORM set_config('request.jwt.claim.sub', test_user::text, true);

  -- Test 1: Finalize a commitment on a resolved case.
  SELECT public.update_payment_commitment(
    test_org, test_commitment, 'fulfilled',
    'Verified payment after accounting reconciliation'
  ) INTO returned_case;

  IF returned_case IS DISTINCT FROM test_case THEN
    RAISE EXCEPTION 'FAIL: Incorrect returned case';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.payment_commitments
    WHERE id = test_commitment AND status = 'fulfilled'
  ) THEN
    RAISE EXCEPTION 'FAIL: Commitment not fulfilled';
  END IF;

  -- Test 2: Resolved case must remain resolved.
  IF NOT EXISTS (
    SELECT 1 FROM public.collection_cases
    WHERE id = test_case AND status = 'resolved'
  ) THEN
    RAISE EXCEPTION 'FAIL: Resolved case was modified';
  END IF;

  -- Test 3: Invoice balance remains unchanged.
  IF NOT EXISTS (
    SELECT 1 FROM public.invoices
    WHERE id = test_invoice
      AND status = 'paid'
      AND outstanding_amount = 0
  ) THEN
    RAISE EXCEPTION 'FAIL: Invoice financial state changed';
  END IF;

  -- Test 4: Audit activity created exactly once.
  SELECT count(*) INTO audit_count
  FROM public.collection_activities
  WHERE case_id = test_case
    AND activity_type = 'payment_update';

  IF audit_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Expected one audit activity, got %', audit_count;
  END IF;

  -- Test 5: Duplicate finalization must be rejected.
  BEGIN
    PERFORM public.update_payment_commitment(
      test_org, test_commitment, 'fulfilled', 'Duplicate attempt'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%already been finalized%' THEN
      duplicate_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT duplicate_rejected THEN
    RAISE EXCEPTION 'FAIL: Duplicate finalization accepted';
  END IF;

  -- Test 6: Unauthorized user must be rejected.
  PERFORM set_config(
    'request.jwt.claim.sub',
    gen_random_uuid()::text,
    true
  );

  BEGIN
    PERFORM public.update_payment_commitment(
      test_org, test_commitment, 'missed', 'Unauthorized attempt'
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%Not authorized%' THEN
      unauthorized_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT unauthorized_rejected THEN
    RAISE EXCEPTION 'FAIL: Unauthorized update accepted';
  END IF;

  RAISE NOTICE 'PASS: All six payment commitment assertions passed';
END;
$test$;

SELECT 'PASS: All six payment commitment assertions passed' AS test_result;

ROLLBACK;
