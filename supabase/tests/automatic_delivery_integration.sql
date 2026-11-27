BEGIN;

SELECT set_config('request.jwt.claim.role', 'service_role', true);

DO $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_accounting_connection uuid := gen_random_uuid();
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
    id, organization_id, external_company_id,
    status, last_sync_completed_at
  )
  VALUES (
    v_accounting_connection, v_org,
    'test-' || v_org::text, 'connected', now()
  );

  INSERT INTO public.accounting_invoice_mappings (
    organization_id, connection_id, invoice_id,
    external_invoice_id, last_synced_at
  )
  VALUES (
    v_org, v_accounting_connection, v_invoice,
    'test-' || v_invoice::text, now()
  );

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

  -- A fresh connection must not authorize a stale invoice.
  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now() - interval '1 minute'
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  SELECT eligible INTO v_eligible
  FROM public.preview_automatic_delivery_preflight(v_case);

  IF v_eligible IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Stale invoice passed preflight';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.preview_automatic_delivery_preflight(v_case) p
    WHERE 'stale_accounting' = ANY(p.reasons)
  ) THEN
    RAISE EXCEPTION 'FAIL: Missing stale accounting reason';
  END IF;

  PERFORM public.refresh_collection_automation_queue();

  IF EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Stale invoice entered queue';
  END IF;

  v_rejected := false;

  BEGIN
    PERFORM public.prepare_automatic_collection_message(v_case);
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Stale invoice allowed preparation';
  END IF;

  -- Missing accounting mapping must also block eligibility.
  DELETE FROM public.accounting_invoice_mappings
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  SELECT eligible INTO v_eligible
  FROM public.preview_automatic_delivery_preflight(v_case);

  IF v_eligible IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Unmapped invoice passed preflight';
  END IF;

  PERFORM public.refresh_collection_automation_queue();

  IF EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Unmapped invoice entered queue';
  END IF;

  -- Restore verified accounting state.
  INSERT INTO public.accounting_invoice_mappings (
    organization_id, connection_id, invoice_id,
    external_invoice_id, last_synced_at
  )
  VALUES (
    v_org, v_accounting_connection, v_invoice,
    'test-' || v_invoice::text, now()
  );

  SELECT eligible INTO v_eligible
  FROM public.preview_automatic_delivery_preflight(v_case);

  IF v_eligible IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Fresh invoice eligibility not restored';
  END IF;

  PERFORM public.refresh_collection_automation_queue();

  IF NOT EXISTS (
    SELECT 1 FROM public.collection_automation_queue
    WHERE case_id = v_case AND state = 'candidate'
  ) THEN
    RAISE EXCEPTION 'FAIL: Fresh invoice missing from queue';
  END IF;

  v_rejected := false;

  RAISE NOTICE 'PASS: Invoice-level accounting freshness checks';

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

  -- An invoice becoming stale after preparation must block claiming.
  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now() - interval '1 minute'
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  v_rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      v_case, v_draft, v_mailbox
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%preflight failed%' THEN
      v_rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'FAIL: Stale invoice allowed delivery claim';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.collection_message_deliveries
    WHERE draft_id = v_draft
  ) THEN
    RAISE EXCEPTION 'FAIL: Stale invoice created delivery record';
  END IF;

  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now()
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  v_rejected := false;

  RAISE NOTICE 'PASS: Stale invoice blocked at claim';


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

  -- Invoice freshness must be rechecked after claiming.
  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now() - interval '1 minute'
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Stale invoice accepted after claim';
  END IF;

  UPDATE public.accounting_invoice_mappings
  SET last_synced_at = now()
  WHERE connection_id = v_accounting_connection
    AND invoice_id = v_invoice;

  IF public.validate_claimed_automatic_delivery(
    (SELECT id FROM public.collection_message_deliveries
     WHERE draft_id = v_draft)
  ) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Invoice freshness validation did not recover';
  END IF;

  RAISE NOTICE 'PASS: Invoice freshness enforced after claim';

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


  -- Verify audited recovery of confirmed pre-submission failures.
  DECLARE
    v_recovery_user uuid := gen_random_uuid();
    v_recovery_draft uuid;
    v_recovery_delivery uuid;
    v_wrong_org uuid := gen_random_uuid();
    v_denied boolean;
    v_role text;
  BEGIN
    INSERT INTO auth.users (id, email)
    VALUES (
      v_recovery_user,
      v_recovery_user::text || '@example.invalid'
    );

    INSERT INTO public.organization_members (
      organization_id, user_id, role
    )
    VALUES (v_org, v_recovery_user, 'owner');

    PERFORM set_config(
      'request.jwt.claim.sub', v_recovery_user::text, true
    );
    PERFORM set_config(
      'request.jwt.claim.role', 'authenticated', true
    );

    -- Unknown outcomes must never qualify for acknowledgement.
    v_denied := false;

    BEGIN
      PERFORM public.acknowledge_automatic_delivery_failure(
        v_org, v_delivery
      );
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM = 'Delivery is not eligible for recovery' THEN
        v_denied := true;
      ELSE
        RAISE;
      END IF;
    END;

    IF NOT v_denied THEN
      RAISE EXCEPTION 'FAIL: Unknown delivery acknowledged';
    END IF;

    PERFORM set_config(
      'request.jwt.claim.role', 'service_role', true
    );

    UPDATE public.collection_message_deliveries
    SET status = 'failed',
        error_code = 'preparation_failed',
        completed_at = now(),
        gmail_message_id = NULL,
        gmail_thread_id = NULL
    WHERE id = v_delivery;

    -- Unacknowledged failure must remain excluded from the queue.
    PERFORM public.refresh_collection_automation_queue();

    IF EXISTS (
      SELECT 1
      FROM public.collection_automation_queue
      WHERE case_id = v_case AND state = 'candidate'
    ) THEN
      RAISE EXCEPTION 'FAIL: Unacknowledged failure queued';
    END IF;

    -- Ordinary members cannot acknowledge failures.
    UPDATE public.organization_members
    SET role = 'member'
    WHERE organization_id = v_org
      AND user_id = v_recovery_user;

    PERFORM set_config(
      'request.jwt.claim.role', 'authenticated', true
    );

    v_denied := false;

    BEGIN
      PERFORM public.acknowledge_automatic_delivery_failure(
        v_org, v_delivery
      );
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM = 'Not authorized' THEN
        v_denied := true;
      ELSE
        RAISE;
      END IF;
    END;

    IF NOT v_denied THEN
      RAISE EXCEPTION 'FAIL: Ordinary member acknowledged failure';
    END IF;

    -- Verify cross-organization authorization.
    v_denied := false;

    BEGIN
      PERFORM public.acknowledge_automatic_delivery_failure(
        v_wrong_org, v_delivery
      );
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM = 'Not authorized' THEN
        v_denied := true;
      ELSE
        RAISE;
      END IF;
    END;

    IF NOT v_denied THEN
      RAISE EXCEPTION 'FAIL: Cross-organization acknowledgement';
    END IF;

    -- Both administrator and owner roles must be supported.
    FOREACH v_role IN ARRAY ARRAY['admin', 'owner']
    LOOP
      BEGIN
        PERFORM set_config(
          'request.jwt.claim.role', 'service_role', true
        );

        UPDATE public.organization_members
        SET role = v_role
        WHERE organization_id = v_org
          AND user_id = v_recovery_user;

        PERFORM set_config(
          'request.jwt.claim.role', 'authenticated', true
        );

        IF public.acknowledge_automatic_delivery_failure(
          v_org, v_delivery
        ) IS DISTINCT FROM true THEN
          RAISE EXCEPTION 'FAIL: Authorized acknowledgement rejected';
        END IF;

        IF public.acknowledge_automatic_delivery_failure(
          v_org, v_delivery
        ) IS DISTINCT FROM false THEN
          RAISE EXCEPTION 'FAIL: Duplicate acknowledgement accepted';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.collection_delivery_failure_acknowledgements
          WHERE delivery_id = v_delivery
            AND organization_id = v_org
            AND acknowledged_by = v_recovery_user
            AND acknowledged_at IS NOT NULL
        ) THEN
          RAISE EXCEPTION 'FAIL: Acknowledgement audit missing';
        END IF;

        RAISE NOTICE 'PASS: Recovery authorization for %', v_role;

        -- Roll back the admin test so the owner can acknowledge.
        IF v_role = 'admin' THEN
          RAISE EXCEPTION USING
            ERRCODE = 'P9002',
            MESSAGE = 'Rollback administrator acknowledgement';
        END IF;

      EXCEPTION WHEN SQLSTATE 'P9002' THEN
        NULL;
      END;
    END LOOP;

    PERFORM set_config(
      'request.jwt.claim.role', 'service_role', true
    );
    PERFORM set_config('request.jwt.claim.sub', '', true);

    -- Original failed delivery must remain intact.
    IF NOT EXISTS (
      SELECT 1
      FROM public.collection_message_deliveries
      WHERE id = v_delivery
        AND draft_id = v_draft
        AND status = 'failed'
        AND error_code = 'preparation_failed'
        AND gmail_message_id IS NULL
        AND gmail_thread_id IS NULL
    ) THEN
      RAISE EXCEPTION 'FAIL: Original delivery was modified';
    END IF;

    PERFORM public.refresh_collection_automation_queue();

    IF NOT EXISTS (
      SELECT 1
      FROM public.collection_automation_queue
      WHERE case_id = v_case AND state = 'candidate'
    ) THEN
      RAISE EXCEPTION 'FAIL: Acknowledged failure remains blocked';
    END IF;

    v_recovery_draft :=
      public.prepare_automatic_collection_message(v_case);

    IF v_recovery_draft IS NULL
       OR v_recovery_draft = v_draft THEN
      RAISE EXCEPTION 'FAIL: Recovery did not create a new draft';
    END IF;

    v_recovery_delivery :=
      public.claim_automatic_collection_message_delivery(
        v_case, v_recovery_draft, v_mailbox
      );

    IF v_recovery_delivery IS NULL
       OR v_recovery_delivery = v_delivery THEN
      RAISE EXCEPTION 'FAIL: Recovery did not create a new claim';
    END IF;

    IF public.validate_claimed_automatic_delivery(
      v_recovery_delivery
    ) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'FAIL: Recovered delivery failed validation';
    END IF;

    -- Acknowledgement must not bypass a subsequent payment.
    UPDATE public.invoices
    SET outstanding_amount = 0, status = 'paid'
    WHERE id = (
      SELECT invoice_id
      FROM public.collection_cases
      WHERE id = v_case
    );

    IF public.validate_claimed_automatic_delivery(
      v_recovery_delivery
    ) IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'FAIL: Recovery bypassed payment protection';
    END IF;

    RAISE NOTICE 'PASS: Complete automatic delivery recovery';

    -- Restore original fixture for subsequent integration tests.
    RAISE EXCEPTION USING
      ERRCODE = 'P9003',
      MESSAGE = 'Rollback synthetic recovery';

  EXCEPTION WHEN SQLSTATE 'P9003' THEN
    NULL;
  END;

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

    INSERT INTO public.accounting_invoice_mappings (
      organization_id, connection_id, invoice_id,
      external_invoice_id, last_synced_at
    )
    VALUES
      (v_org, v_accounting_connection, v_second_invoice,
       'test-' || v_second_invoice::text, now()),
      (v_org, v_accounting_connection, v_other_invoice,
       'test-' || v_other_invoice::text, now());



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


    -- Verify Gmail message identifiers cannot be reused.
    DECLARE
      v_shared_message text := 'unique-test-' || gen_random_uuid()::text;
      v_shared_thread text := 'thread-test-' || gen_random_uuid()::text;
      v_blocked boolean := false;
    BEGIN
      UPDATE public.collection_message_deliveries
      SET status = 'sent',
          gmail_message_id = v_shared_message,
          gmail_thread_id = v_shared_thread,
          completed_at = now()
      WHERE id = v_manual_delivery;

      UPDATE public.collection_message_deliveries
      SET status = 'unknown',
          requested_at = now() - interval '30 minutes',
          gmail_message_id = NULL,
          gmail_thread_id = NULL
      WHERE id = v_delivery;

      BEGIN
        PERFORM public.reconcile_verified_collection_delivery(
          v_delivery, v_org, v_mailbox,
          v_shared_message, v_shared_thread,
          now() - interval '20 minutes'
        );
      EXCEPTION WHEN OTHERS THEN
        IF SQLERRM = 'Gmail message already associated with another delivery' THEN
          v_blocked := true;
        ELSE
          RAISE;
        END IF;
      END;

      IF NOT v_blocked THEN
        RAISE EXCEPTION 'FAIL: Duplicate Gmail reconciliation accepted';
      END IF;

      v_blocked := false;

      BEGIN
        UPDATE public.collection_message_deliveries
        SET gmail_message_id = v_shared_message
        WHERE id = v_delivery;
      EXCEPTION WHEN unique_violation THEN
        v_blocked := true;
      END;

      IF NOT v_blocked THEN
        RAISE EXCEPTION 'FAIL: Gmail unique index did not prevent duplication';
      END IF;

      IF NOT EXISTS (
        SELECT 1
        FROM public.collection_message_deliveries
        WHERE id = v_delivery
          AND status = 'unknown'
          AND gmail_message_id IS NULL
      ) THEN
        RAISE EXCEPTION 'FAIL: Duplicate attempt modified delivery';
      END IF;

      RAISE NOTICE 'PASS: Cross-delivery Gmail uniqueness enforced';

      RAISE EXCEPTION USING
        ERRCODE = 'P9003',
        MESSAGE = 'Rollback duplicate identifier fixture';

    EXCEPTION WHEN SQLSTATE 'P9003' THEN
      NULL;
    END;

    RAISE NOTICE 'PASS: Manual-to-automatic delivery protection';
  END;


  -- Verify atomic Gmail delivery reconciliation.
  DECLARE
    v_original_status text;
    v_sent_at timestamptz := now() - interval '20 minutes';
    v_requested_at timestamptz := now() - interval '30 minutes';
    v_gmail_id text := 'verified-' || gen_random_uuid()::text;
    v_thread_id text := 'thread-' || gen_random_uuid()::text;
    v_activity_count bigint;
    v_reconciled boolean;
    v_audit record;
    v_case_status text;
    v_test_status text;
    v_denied boolean;
  BEGIN
    FOREACH v_original_status IN ARRAY ARRAY['sending', 'unknown']
    LOOP
      BEGIN
        UPDATE public.collection_message_deliveries
        SET status = v_original_status,
            requested_at = v_requested_at,
            completed_at = CASE
              WHEN v_original_status = 'unknown' THEN v_sent_at
              ELSE NULL
            END,
            error_code = 'synthetic_original_error',
            gmail_message_id = NULL,
            gmail_thread_id = NULL
        WHERE id = v_delivery;

        UPDATE public.collection_cases
        SET status = 'not_contacted',
            last_contact_at = NULL
        WHERE id = v_case;

        SELECT count(*) INTO v_activity_count
        FROM public.collection_activities
        WHERE case_id = v_case;

        v_reconciled :=
          public.reconcile_verified_collection_delivery(
            v_delivery, v_org, v_mailbox,
            v_gmail_id, v_thread_id, v_sent_at
          );

        IF v_reconciled IS DISTINCT FROM true THEN
          RAISE EXCEPTION 'FAIL: Reconciliation rejected';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.collection_message_deliveries
          WHERE id = v_delivery
            AND status = 'sent'
            AND gmail_message_id = v_gmail_id
            AND gmail_thread_id = v_thread_id
            AND completed_at = v_sent_at
            AND error_code IS NULL
        ) THEN
          RAISE EXCEPTION 'FAIL: Verified delivery not recorded';
        END IF;

        SELECT * INTO v_audit
        FROM public.collection_delivery_reconciliations
        WHERE delivery_id = v_delivery;

        IF NOT FOUND
          OR v_audit.previous_status IS DISTINCT FROM v_original_status
          OR v_audit.previous_error_code IS DISTINCT FROM
             'synthetic_original_error'
          OR v_audit.verified_sent_at IS DISTINCT FROM v_sent_at
        THEN
          RAISE EXCEPTION 'FAIL: Original delivery evidence lost';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.collection_cases
          WHERE id = v_case
            AND status = 'awaiting_reply'
            AND last_contact_at = v_sent_at
        ) THEN
          RAISE EXCEPTION 'FAIL: Case contact not reconciled';
        END IF;

        v_reconciled :=
          public.reconcile_verified_collection_delivery(
            v_delivery, v_org, v_mailbox,
            v_gmail_id, v_thread_id, v_sent_at
          );

        IF v_reconciled IS DISTINCT FROM false THEN
          RAISE EXCEPTION 'FAIL: Duplicate reconciliation accepted';
        END IF;

        IF (
          SELECT count(*)
          FROM public.collection_activities
          WHERE case_id = v_case
        ) <> v_activity_count + 1 THEN
          RAISE EXCEPTION 'FAIL: Incorrect reconciliation activity count';
        END IF;

        RAISE NOTICE 'PASS: Atomic reconciliation of %',
          v_original_status;

        RAISE EXCEPTION USING
          ERRCODE = 'P9002',
          MESSAGE = 'Rollback reconciliation fixture';

      EXCEPTION WHEN SQLSTATE 'P9002' THEN
        NULL;
      END;
    END LOOP;

    -- Protected collection statuses must remain unchanged.
    FOREACH v_test_status IN ARRAY
      ARRAY['disputed', 'resolved', 'payment_promised']
    LOOP
      BEGIN
        UPDATE public.collection_message_deliveries
        SET status = 'unknown',
            requested_at = v_requested_at,
            gmail_message_id = NULL,
            gmail_thread_id = NULL
        WHERE id = v_delivery;

        UPDATE public.collection_cases
        SET status = v_test_status
        WHERE id = v_case;

        v_reconciled :=
          public.reconcile_verified_collection_delivery(
            v_delivery, v_org, v_mailbox,
            v_gmail_id, v_thread_id, v_sent_at
          );

        IF v_reconciled IS DISTINCT FROM true THEN
          RAISE EXCEPTION 'FAIL: Protected case reconciliation rejected';
        END IF;

        SELECT status INTO v_case_status
        FROM public.collection_cases
        WHERE id = v_case;

        IF v_case_status IS DISTINCT FROM v_test_status THEN
          RAISE EXCEPTION 'FAIL: Protected case status overwritten';
        END IF;

        RAISE NOTICE 'PASS: Protected case status %', v_test_status;

        RAISE EXCEPTION USING
          ERRCODE = 'P9002',
          MESSAGE = 'Rollback protected case fixture';

      EXCEPTION WHEN SQLSTATE 'P9002' THEN
        NULL;
      END;
    END LOOP;


    -- Verify reconciliation rejects invalid evidence and scope.
    DECLARE
      v_scenario record;
      v_blocked boolean;
    BEGIN
      UPDATE public.collection_message_deliveries
      SET status = 'unknown',
          requested_at = v_requested_at,
          gmail_message_id = NULL,
          gmail_thread_id = NULL
      WHERE id = v_delivery;

      FOR v_scenario IN
        SELECT * FROM (VALUES
          ('Wrong organization', gen_random_uuid(), v_mailbox,
           v_gmail_id, v_thread_id, v_sent_at,
           'Delivery not found'),

          ('Wrong mailbox', v_org, gen_random_uuid(),
           v_gmail_id, v_thread_id, v_sent_at,
           'Delivery not found'),

          ('Missing Gmail ID', v_org, v_mailbox,
           '', v_thread_id, v_sent_at,
           'Missing verification evidence'),

          ('Missing thread ID', v_org, v_mailbox,
           v_gmail_id, '', v_sent_at,
           'Missing verification evidence'),

          ('Predating timestamp', v_org, v_mailbox,
           v_gmail_id, v_thread_id,
           v_requested_at - interval '1 minute',
           'Invalid verified timestamp'),

          ('Future timestamp', v_org, v_mailbox,
           v_gmail_id, v_thread_id,
           now() + interval '1 hour',
           'Invalid verified timestamp')
        ) AS scenarios(
          name, org_id, mailbox_id, message_id,
          thread_id, sent_at, expected_error
        )
      LOOP
        v_blocked := false;

        BEGIN
          PERFORM public.reconcile_verified_collection_delivery(
            v_delivery,
            v_scenario.org_id,
            v_scenario.mailbox_id,
            v_scenario.message_id,
            v_scenario.thread_id,
            v_scenario.sent_at
          );
        EXCEPTION WHEN OTHERS THEN
          IF SQLERRM = v_scenario.expected_error THEN
            v_blocked := true;
          ELSE
            RAISE;
          END IF;
        END;

        IF NOT v_blocked THEN
          RAISE EXCEPTION 'FAIL: % accepted', v_scenario.name;
        END IF;

        RAISE NOTICE 'PASS: % rejected', v_scenario.name;
      END LOOP;

      IF NOT EXISTS (
        SELECT 1
        FROM public.collection_message_deliveries
        WHERE id = v_delivery AND status = 'unknown'
      ) OR EXISTS (
        SELECT 1
        FROM public.collection_delivery_reconciliations
        WHERE delivery_id = v_delivery
      ) THEN
        RAISE EXCEPTION 'FAIL: Rejected verification modified delivery';
      END IF;

      RAISE NOTICE 'PASS: Rejected verification leaves delivery unchanged';
    END;


    -- Verify conflicting evidence and minimum delivery age.
    DECLARE
      v_scenario record;
      v_blocked boolean;
      v_newer_contact timestamptz := now() - interval '5 minutes';
    BEGIN
      FOR v_scenario IN
        SELECT * FROM (VALUES
          ('Conflicting message ID',
           'existing-message', NULL::text, v_requested_at,
           'Conflicting Gmail message evidence'),

          ('Conflicting thread ID',
           NULL::text, 'existing-thread', v_requested_at,
           'Conflicting Gmail thread evidence'),

          ('Recent delivery',
           NULL::text, NULL::text, now() - interval '2 minutes',
           'Delivery is too recent')
        ) AS scenarios(
          name, existing_message, existing_thread,
          requested_at, expected_error
        )
      LOOP
        UPDATE public.collection_message_deliveries
        SET status = 'unknown',
            requested_at = v_scenario.requested_at,
            gmail_message_id = v_scenario.existing_message,
            gmail_thread_id = v_scenario.existing_thread
        WHERE id = v_delivery;

        v_blocked := false;

        BEGIN
          PERFORM public.reconcile_verified_collection_delivery(
            v_delivery, v_org, v_mailbox,
            v_gmail_id, v_thread_id, v_sent_at
          );
        EXCEPTION WHEN OTHERS THEN
          IF SQLERRM = v_scenario.expected_error THEN
            v_blocked := true;
          ELSE
            RAISE;
          END IF;
        END;

        IF NOT v_blocked THEN
          RAISE EXCEPTION 'FAIL: % accepted', v_scenario.name;
        END IF;

        RAISE NOTICE 'PASS: % rejected', v_scenario.name;
      END LOOP;

      UPDATE public.collection_message_deliveries
      SET status = 'unknown',
          requested_at = v_requested_at,
          gmail_message_id = NULL,
          gmail_thread_id = NULL
      WHERE id = v_delivery;

      BEGIN
        UPDATE public.collection_cases
        SET status = 'follow_up_due',
            last_contact_at = v_newer_contact
        WHERE id = v_case;

        IF public.reconcile_verified_collection_delivery(
          v_delivery, v_org, v_mailbox,
          v_gmail_id, v_thread_id, v_sent_at
        ) IS DISTINCT FROM true THEN
          RAISE EXCEPTION 'FAIL: Historical reconciliation rejected';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.collection_cases
          WHERE id = v_case
            AND status = 'follow_up_due'
            AND last_contact_at = v_newer_contact
        ) THEN
          RAISE EXCEPTION 'FAIL: Newer case state overwritten';
        END IF;

        RAISE NOTICE 'PASS: Newer case state preserved';

        RAISE EXCEPTION USING
          ERRCODE = 'P9002',
          MESSAGE = 'Rollback historical reconciliation fixture';

      EXCEPTION WHEN SQLSTATE 'P9002' THEN
        NULL;
      END;
    END;

    -- Reject unauthorized execution.
    PERFORM set_config(
      'request.jwt.claim.role', 'authenticated', true
    );

    v_denied := false;

    BEGIN
      PERFORM public.reconcile_verified_collection_delivery(
        v_delivery, v_org, v_mailbox,
        v_gmail_id, v_thread_id, v_sent_at
      );
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM = 'Not authorized' THEN
        v_denied := true;
      ELSE
        RAISE;
      END IF;
    END;

    PERFORM set_config(
      'request.jwt.claim.role', 'service_role', true
    );

    IF NOT v_denied THEN
      RAISE EXCEPTION 'FAIL: Unauthorized reconciliation accepted';
    END IF;

    RAISE NOTICE 'PASS: Unauthorized reconciliation rejected';

    IF has_function_privilege(
      'authenticated',
      'public.reconcile_verified_collection_delivery(uuid,uuid,uuid,text,text,timestamptz)',
      'EXECUTE'
    ) OR has_function_privilege(
      'anon',
      'public.reconcile_verified_collection_delivery(uuid,uuid,uuid,text,text,timestamptz)',
      'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'FAIL: Public reconciliation permissions';
    END IF;

    RAISE NOTICE 'PASS: Reconciliation execution permissions';
  END;

END;
$test$;

SELECT 'PASS: Automatic delivery integration safety checks' AS test_result;

ROLLBACK;
