BEGIN;

SELECT set_config('request.jwt.claim.role', 'service_role', true);

DO $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_invoice uuid := gen_random_uuid();
  v_case uuid := gen_random_uuid();
  v_mailbox uuid := gen_random_uuid();
  v_draft uuid;
  v_delivery uuid;
  v_outcome text;
  v_message_id text;
  v_thread_id text;
  v_eligible boolean;
  v_rejected boolean := false;
BEGIN
  INSERT INTO public.organizations (id, name)
  VALUES (v_org, 'Recensa Integration Test');

  INSERT INTO public.customers (id, organization_id, name, email)
  VALUES (v_customer, v_org, 'Test Customer', 'customer@example.com');

  INSERT INTO public.invoices (
    id, organization_id, customer_id, invoice_number,
    currency, total_amount, outstanding_amount, due_date, status
  )
  VALUES (
    v_invoice, v_org, v_customer, 'TEST-' || left(v_invoice::text, 8),
    'USD', 1000, 1000, current_date - 30, 'open'
  );

  INSERT INTO public.collection_cases (
    id, organization_id, invoice_id, status
  )
  VALUES (v_case, v_org, v_invoice, 'not_contacted');

  INSERT INTO public.accounting_connections (
    organization_id, external_company_id, status, last_sync_completed_at
  )
  VALUES (v_org, 'test-' || v_org::text, 'connected', now());

  INSERT INTO public.company_email_connections (
    id, organization_id, provider, email_address,
    status, gmail_read_enabled
  )
  VALUES (
    v_mailbox, v_org, 'google', 'sender@example.com',
    'connected', true
  );

  INSERT INTO public.gmail_reply_sync_state (
    connection_id, organization_id, sync_status, last_success_at
  )
  VALUES (v_mailbox, v_org, 'healthy', now());

  INSERT INTO public.collection_automation_settings (
    organization_id, enabled, activated_at
  )
  VALUES (v_org, true, now());

  SELECT eligible INTO v_eligible
  FROM public.preview_automatic_delivery_preflight(v_case);

  IF v_eligible IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Synthetic invoice did not pass preflight';
  END IF;

  -- An eligible invoice must enter the automatic queue.
  PERFORM public.refresh_collection_automation_queue();

  IF NOT EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case
      AND organization_id = v_org
      AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Eligible invoice missing from queue';
  END IF;

  -- Disabling automation must remove candidate eligibility.
  UPDATE public.collection_automation_settings
  SET enabled = false
  WHERE organization_id = v_org;

  PERFORM public.refresh_collection_automation_queue();

  IF EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Disabled automation remained in queue';
  END IF;

  UPDATE public.collection_automation_settings
  SET enabled = true
  WHERE organization_id = v_org;

  PERFORM public.refresh_collection_automation_queue();

  IF NOT EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Queue eligibility did not recover';
  END IF;



  -- Verify fair ordering using isolated synthetic queue records.
  CREATE TEMP TABLE fairness_test_queue (
    case_id integer PRIMARY KEY,
    queued_at timestamptz NOT NULL,
    last_inspected_at timestamptz
  ) ON COMMIT DROP;

  INSERT INTO fairness_test_queue VALUES
    (1, now() - interval '3 hours', NULL),
    (2, now() - interval '2 hours', NULL),
    (3, now() - interval '1 hour', NULL);

  IF (
    SELECT case_id FROM fairness_test_queue
    ORDER BY last_inspected_at ASC NULLS FIRST,
             queued_at ASC, case_id ASC
    LIMIT 1
  ) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Initial queue ordering failed';
  END IF;

  UPDATE fairness_test_queue
  SET last_inspected_at = now()
  WHERE case_id = 1;

  IF (
    SELECT case_id FROM fairness_test_queue
    ORDER BY last_inspected_at ASC NULLS FIRST,
             queued_at ASC, case_id ASC
    LIMIT 1
  ) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Queue rotation failed';
  END IF;

  UPDATE fairness_test_queue
  SET last_inspected_at = now()
  WHERE case_id = 2;

  IF (
    SELECT case_id FROM fairness_test_queue
    ORDER BY last_inspected_at ASC NULLS FIRST,
             queued_at ASC, case_id ASC
    LIMIT 1
  ) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Uninspected candidate priority failed';
  END IF;

  -- Queue refresh must preserve candidate inspection history.
  UPDATE public.collection_automation_queue
  SET last_inspected_at = now() - interval '10 minutes'
  WHERE case_id = v_case;

  PERFORM public.refresh_collection_automation_queue();

  IF NOT EXISTS (
    SELECT 1
    FROM public.collection_automation_queue
    WHERE case_id = v_case
      AND state = 'candidate'
      AND last_inspected_at = now() - interval '10 minutes'
  ) THEN
    RAISE EXCEPTION 'Queue refresh lost inspection history';
  END IF;

  v_draft := public.prepare_automatic_collection_message(v_case);

  IF NOT EXISTS (
    SELECT 1
    FROM public.collection_automatic_draft_snapshots
    WHERE draft_id = v_draft
      AND invoice_id = v_invoice
      AND outstanding_amount = 1000
  ) THEN
    RAISE EXCEPTION 'FAIL: Draft snapshot missing or incorrect';
  END IF;

  UPDATE public.invoices
  SET outstanding_amount = 500
  WHERE id = v_invoice;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%snapshot is stale or missing%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Changed invoice balance did not block delivery';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) THEN
    RAISE EXCEPTION 'FAIL: Delivery created despite stale snapshot';
  END IF;

  -- A pending customer reply must block both preparation and claiming.
  INSERT INTO public.customer_email_replies (
    organization_id, case_id, connection_id,
    gmail_message_id, gmail_thread_id,
    sender_email, received_at, review_status
  )
  VALUES (
    v_org, v_case, v_mailbox,
    'test-reply-' || v_case::text,
    'test-thread-' || v_case::text,
    'customer@example.com', now(), 'pending'
  );

  v_rejected := false;

  BEGIN
    PERFORM public.prepare_automatic_collection_message(v_case);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%reply requires review%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Pending reply did not block preparation';
  END IF;

  -- Restore invoice snapshot before testing the reply guard on claim.
  UPDATE public.invoices
  SET outstanding_amount = 1000
  WHERE id = v_invoice;

  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%reply awaiting review%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Pending reply did not block claim';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) THEN
    RAISE EXCEPTION 'FAIL: Delivery created while reply pending';
  END IF;

  -- Remove only the synthetic reply, within this rollback transaction.
  DELETE FROM public.customer_email_replies
  WHERE organization_id = v_org
    AND case_id = v_case;

  -- A second eligible Gmail mailbox must block automatic claims.
  INSERT INTO public.company_email_connections (
    organization_id, provider, email_address,
    status, gmail_read_enabled
  )
  VALUES (
    v_org, 'google', 'second-sender@example.com',
    'connected', true
  )
  RETURNING id INTO v_mailbox;

  INSERT INTO public.gmail_reply_sync_state (
    connection_id, organization_id, sync_status, last_success_at
  )
  VALUES (v_mailbox, v_org, 'healthy', now());

  -- Restore the invoice to its original snapshot.
  UPDATE public.invoices
  SET outstanding_amount = 1000
  WHERE id = v_invoice;

  -- Ambiguous mailbox configuration must block queue eligibility.
  PERFORM public.refresh_collection_automation_queue();

  IF EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Ambiguous mailbox accepted into queue';
  END IF;

  -- Multiple eligible mailboxes must prevent an automatic claim.
  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%Multiple eligible Google mailboxes%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Multiple eligible Gmail mailboxes were accepted';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) THEN
    RAISE EXCEPTION 'FAIL: Delivery created with ambiguous sender';
  END IF;

  -- Resolve sender ambiguity before testing a successful claim.
  UPDATE public.company_email_connections
  SET status = 'disconnected'
  WHERE id = v_mailbox;

  SELECT id INTO v_mailbox
  FROM public.company_email_connections
  WHERE organization_id = v_org
    AND email_address = 'sender@example.com';

  -- Disconnecting the additional mailbox must restore eligibility.
  PERFORM public.refresh_collection_automation_queue();

  IF NOT EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Queue did not recover after mailbox disconnection';
  END IF;

  RAISE NOTICE 'PASS: Queue eligibility and mailbox uniqueness';

  -- Exactly one eligible mailbox remains.
  PERFORM public.claim_automatic_collection_message_delivery(
    v_case, v_draft, v_mailbox
  );

  IF (
    SELECT count(*)
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
      AND origin = 'automatic'
      AND status = 'sending'
  ) <> 1 THEN
    RAISE EXCEPTION 'FAIL: Expected exactly one successful claim';
  END IF;

  -- A claimed delivery must no longer be a queue candidate.
  PERFORM public.refresh_collection_automation_queue();

  IF EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Claimed delivery remained in candidate queue';
  END IF;

  -- Final validation must accept the worker's own sending record.
  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Valid claimed delivery rejected';
  END IF;

  -- A paid invoice must invalidate the claimed delivery.
  UPDATE public.invoices
  SET outstanding_amount = 0, status = 'paid'
  WHERE id = v_invoice;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Paid invoice accepted';
  END IF;

  UPDATE public.invoices
  SET outstanding_amount = 1000, status = 'open'
  WHERE id = v_invoice;

  -- A pending customer reply must stop a claimed delivery.
  INSERT INTO public.customer_email_replies (
    organization_id, case_id, connection_id,
    gmail_message_id, gmail_thread_id,
    sender_email, received_at, review_status
  ) VALUES (
    v_org, v_case, v_mailbox,
    'final-check-' || v_case::text,
    'final-thread-' || v_case::text,
    'customer@example.com', now(), 'pending'
  );

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Pending reply accepted';
  END IF;

  DELETE FROM public.customer_email_replies
  WHERE organization_id = v_org AND case_id = v_case;

  -- Disabled automation must stop the claimed delivery.
  UPDATE public.collection_automation_settings
  SET enabled = false
  WHERE organization_id = v_org;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Disabled automation accepted';
  END IF;

  UPDATE public.collection_automation_settings
  SET enabled = true
  WHERE organization_id = v_org;

  -- A disconnected Gmail mailbox must stop delivery.
  UPDATE public.company_email_connections
  SET status = 'disconnected'
  WHERE id = v_mailbox;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Disconnected mailbox accepted';
  END IF;

  UPDATE public.company_email_connections
  SET status = 'connected'
  WHERE id = v_mailbox;


  -- Stale Gmail synchronization must block submission.
  UPDATE public.gmail_reply_sync_state
        SET last_success_at = now() - interval '30 minutes'
        WHERE connection_id = v_mailbox;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Stale Gmail synchronization accepted';
  END IF;

  UPDATE public.gmail_reply_sync_state
        SET last_success_at = now()
        WHERE connection_id = v_mailbox;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Validation did not recover after Stale Gmail synchronization';
  END IF;


  -- Stale accounting synchronization must block submission.
  UPDATE public.accounting_connections
        SET last_sync_completed_at = now() - interval '2 hours'
        WHERE organization_id = v_org;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Stale accounting synchronization accepted';
  END IF;

  UPDATE public.accounting_connections
        SET last_sync_completed_at = now()
        WHERE organization_id = v_org;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Validation did not recover after Stale accounting synchronization';
  END IF;


  -- Changed customer recipient must block submission.
  UPDATE public.customers
        SET email = 'changed@example.com'
        WHERE id = v_customer;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Changed customer recipient accepted';
  END IF;

  UPDATE public.customers
        SET email = 'customer@example.com'
        WHERE id = v_customer;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Validation did not recover after Changed customer recipient';
  END IF;


  -- Non-service roles must not have access to the validator.
  IF has_function_privilege(
    'authenticated',
    'public.validate_claimed_automatic_delivery(uuid)',
    'EXECUTE'
  ) OR has_function_privilege(
    'anon',
    'public.validate_claimed_automatic_delivery(uuid)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'FAIL: Unauthorized validator access';
  END IF;

  IF public.validate_claimed_automatic_delivery(
    gen_random_uuid()
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Nonexistent delivery accepted';
  END IF;

  -- A changed invoice snapshot must also invalidate delivery.
  UPDATE public.invoices
  SET outstanding_amount = 900
  WHERE id = v_invoice;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Changed invoice snapshot accepted';
  END IF;

  UPDATE public.invoices
  SET outstanding_amount = 1000
  WHERE id = v_invoice;

  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%already claimed%'
       OR SQLERRM LIKE '%preflight failed%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Duplicate automatic delivery claim accepted';
  END IF;

  IF (
    SELECT count(*)
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) <> 1 THEN
    RAISE EXCEPTION 'FAIL: Duplicate delivery record created';
  END IF;
  -- Simulate a worker interruption after claiming delivery.
  -- The unresolved 'sending' record must block all automatic retries.
  v_rejected := false;

  BEGIN
    PERFORM public.prepare_automatic_collection_message(v_case);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%uncertain_delivery%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Interrupted sending allowed new preparation';
  END IF;

  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%already claimed%'
       OR SQLERRM LIKE '%uncertain_delivery%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Interrupted sending allowed another claim';
  END IF;

  IF (
    SELECT count(*)
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) <> 1 THEN
    RAISE EXCEPTION 'FAIL: Interrupted sending created duplicate deliveries';
  END IF;

  -- Exercise actual completion for every supported outcome.
  SELECT id INTO STRICT v_delivery
  FROM public.collection_message_deliveries
  WHERE draft_id = v_draft;

  FOREACH v_outcome IN ARRAY ARRAY['sent', 'failed', 'unknown']
  LOOP
    BEGIN
      v_message_id := CASE WHEN v_outcome = 'sent'
        THEN 'test-message-' || v_delivery::text ELSE NULL END;

      v_thread_id := CASE WHEN v_outcome = 'sent'
        THEN 'test-thread-' || v_delivery::text ELSE NULL END;

      PERFORM public.complete_collection_message_delivery(
        v_delivery,
        v_outcome,
        v_message_id,
        CASE WHEN v_outcome = 'sent'
          THEN NULL ELSE 'synthetic_test' END,
        v_thread_id
      );

      IF NOT EXISTS (
        SELECT 1
        FROM public.collection_message_deliveries
        WHERE id = v_delivery
          AND status = v_outcome
          AND completed_at IS NOT NULL
          AND gmail_message_id IS NOT DISTINCT FROM v_message_id
          AND gmail_thread_id IS NOT DISTINCT FROM v_thread_id
          AND error_code IS NOT DISTINCT FROM
            CASE WHEN v_outcome = 'sent'
              THEN NULL ELSE 'synthetic_test' END
      ) THEN
        RAISE EXCEPTION 'FAIL: Incorrect completion for %', v_outcome;
      END IF;

      IF v_outcome = 'sent' THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.collection_cases
          WHERE id = v_case
            AND status = 'awaiting_reply'
            AND last_contact_at IS NOT NULL
        ) THEN
          RAISE EXCEPTION 'FAIL: Successful completion did not update case';
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.collection_activities
          WHERE organization_id = v_org
            AND case_id = v_case
            AND activity_type = 'status_change'
            AND created_by IS NULL
            AND content = 'Payment reminder sent by email to customer@example.com'
        ) THEN
          RAISE EXCEPTION 'FAIL: Automatic delivery activity missing';
        END IF;
      ELSE
        IF NOT EXISTS (
          SELECT 1 FROM public.collection_cases
          WHERE id = v_case
            AND status = 'not_contacted'
            AND last_contact_at IS NULL
        ) THEN
          RAISE EXCEPTION 'FAIL: Unsuccessful delivery updated contact status';
        END IF;

        IF EXISTS (
          SELECT 1 FROM public.collection_activities
          WHERE organization_id = v_org
            AND case_id = v_case
            AND content LIKE 'Payment reminder sent by email to %'
        ) THEN
          RAISE EXCEPTION 'FAIL: Unsuccessful delivery recorded as sent';
        END IF;
      END IF;

      -- Finalized delivery must reject another completion.
      v_rejected := false;

      BEGIN
        PERFORM public.complete_collection_message_delivery(
          v_delivery, 'failed', NULL, 'duplicate_completion', NULL
        );
      EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%already finalized%' THEN
          v_rejected := true;
        ELSE
          RAISE;
        END IF;
      END;

      IF NOT v_rejected THEN
        RAISE EXCEPTION 'FAIL: Duplicate completion accepted';
      END IF;

      RAISE NOTICE 'PASS: Actual completion outcome %', v_outcome;

      -- Roll back this outcome before testing the next one.
      RAISE EXCEPTION USING
        ERRCODE = 'P9001',
        MESSAGE = 'Rollback synthetic completion';

    EXCEPTION WHEN SQLSTATE 'P9001' THEN
      NULL;
    END;
  END LOOP;

  -- Failed automatic deliveries must not be retried automatically.
  UPDATE public.collection_message_deliveries
  SET status = 'failed'
  WHERE draft_id = v_draft;

  v_rejected := false;

  BEGIN
    PERFORM public.prepare_automatic_collection_message(v_case);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%Previous automatic delivery requires recovery%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Failed delivery allowed another preparation';
  END IF;

  -- An uncertain outcome must also block further automatic delivery.
  UPDATE public.collection_message_deliveries
  SET status = 'unknown'
  WHERE draft_id = v_draft;

  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%already claimed%'
       OR SQLERRM LIKE '%requires review%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Unknown delivery allowed another claim';
  END IF;

  -- An uncertain Gmail outcome must block preparation of a new draft.
  v_rejected := false;

  BEGIN
    PERFORM public.prepare_automatic_collection_message(v_case);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%'
       OR SQLERRM LIKE '%requires review%'
       OR SQLERRM LIKE '%requires recovery%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Unknown delivery allowed new preparation';
  END IF;

  IF (
    SELECT count(*)
    FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) <> 1 THEN
    RAISE EXCEPTION 'FAIL: Recovery tests created duplicate deliveries';
  END IF;

  -- Verify customer-level delivery isolation.
  DECLARE
    v_second_invoice uuid := gen_random_uuid();
    v_second_case uuid := gen_random_uuid();
    v_other_customer uuid := gen_random_uuid();
    v_other_invoice uuid := gen_random_uuid();
    v_other_case uuid := gen_random_uuid();
    v_conflict_status text;
    v_test_user uuid := gen_random_uuid();
    v_manual_draft uuid := gen_random_uuid();
    v_manual_delivery uuid;
    v_manual_rejected boolean;
    v_check record;
  BEGIN
    INSERT INTO public.customers (id, organization_id, name, email)
    VALUES (v_other_customer, v_org, 'Unrelated Test Customer',
      'unrelated@example.invalid');

    INSERT INTO public.invoices (
      id, organization_id, customer_id, invoice_number,
      currency, total_amount, outstanding_amount, due_date, status
    )
    VALUES
      (v_second_invoice, v_org, v_customer,
       'TEST-' || v_second_invoice::text,
       'USD', 500, 500, current_date - 30, 'open'),
      (v_other_invoice, v_org, v_other_customer,
       'TEST-' || v_other_invoice::text,
       'USD', 500, 500, current_date - 30, 'open');

    INSERT INTO public.collection_cases (
      id, organization_id, invoice_id, status
    )
    VALUES
      (v_second_case, v_org, v_second_invoice, 'not_contacted'),
      (v_other_case, v_org, v_other_invoice, 'not_contacted');


    INSERT INTO auth.users (id, email)
    VALUES (v_test_user, v_test_user::text || '@example.invalid');

    INSERT INTO public.organization_members (
      organization_id, user_id, role
    )
    VALUES (v_org, v_test_user, 'owner');

    INSERT INTO public.collection_message_drafts (
      id, organization_id, case_id, subject, body,
      status, created_by, approved_by, approved_at, origin
    )
    VALUES (
      v_manual_draft, v_org, v_second_case,
      'Synthetic reminder', 'Synthetic test message',
      'approved', v_test_user, v_test_user, now(), 'manual'
    );

    FOREACH v_conflict_status IN ARRAY ARRAY['sending', 'unknown']
    LOOP
      UPDATE public.collection_message_deliveries
      SET status = v_conflict_status
      WHERE id = v_delivery;

      SELECT * INTO v_check
      FROM public.preview_automatic_delivery_preflight(v_second_case);

      IF v_check.eligible IS DISTINCT FROM false
        OR NOT coalesce(
          'customer_delivery_unresolved' = ANY(v_check.reasons), false
        )
      THEN
        RAISE EXCEPTION
          'FAIL: Cross-invoice protection missing for %',
          v_conflict_status;
      END IF;

      SELECT * INTO v_check
      FROM public.preview_automatic_delivery_preflight(v_other_case);

      IF v_check.eligible IS DISTINCT FROM true THEN
        RAISE EXCEPTION
          'FAIL: Unrelated customer blocked: %', v_check.reasons;
      END IF;


      PERFORM set_config(
        'request.jwt.claim.sub', v_test_user::text, true
      );
      PERFORM set_config(
        'request.jwt.claim.role', 'authenticated', true
      );

      v_manual_rejected := false;

      BEGIN
        PERFORM public.claim_collection_message_delivery(
          v_org, v_second_case, v_manual_draft, v_mailbox
        );
      EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE '%Previous email delivery requires verification%' THEN
          v_manual_rejected := true;
        ELSE
          RAISE;
        END IF;
      END;

      IF NOT v_manual_rejected THEN
        RAISE EXCEPTION
          'FAIL: Manual claim accepted despite % delivery',
          v_conflict_status;
      END IF;

      PERFORM set_config(
        'request.jwt.claim.role', 'service_role', true
      );
      PERFORM set_config('request.jwt.claim.sub', '', true);

      RAISE NOTICE
        'PASS: Manual claim blocked for %', v_conflict_status;

      RAISE NOTICE
        'PASS: Customer-level isolation for %', v_conflict_status;
    END LOOP;

    -- Remove the synthetic automatic delivery conflict.
    UPDATE public.collection_message_deliveries
    SET status = 'failed'
    WHERE id = v_delivery;

    -- Claim an approved manual reminder.
    PERFORM set_config(
      'request.jwt.claim.sub', v_test_user::text, true
    );
    PERFORM set_config(
      'request.jwt.claim.role', 'authenticated', true
    );

    v_manual_delivery := public.claim_collection_message_delivery(
      v_org, v_second_case, v_manual_draft, v_mailbox
    );

    IF v_manual_delivery IS NULL THEN
      RAISE EXCEPTION 'FAIL: Eligible manual claim rejected';
    END IF;

    PERFORM set_config(
      'request.jwt.claim.role', 'service_role', true
    );
    PERFORM set_config('request.jwt.claim.sub', '', true);

    FOREACH v_conflict_status IN ARRAY ARRAY['sending', 'unknown']
    LOOP
      UPDATE public.collection_message_deliveries
      SET status = v_conflict_status
      WHERE id = v_manual_delivery;

      SELECT * INTO v_check
      FROM public.preview_automatic_delivery_preflight(v_case);

      IF v_check.eligible IS DISTINCT FROM false
        OR NOT coalesce(
          'customer_delivery_unresolved' = ANY(v_check.reasons), false
        )
      THEN
        RAISE EXCEPTION
          'FAIL: Manual delivery did not block automatic preflight';
      END IF;
    END LOOP;

    RAISE NOTICE 'PASS: Manual-to-automatic delivery protection';
  END;

END;
$test$;

SELECT 'PASS: Automatic delivery integration safety checks' AS test_result;

ROLLBACK;
