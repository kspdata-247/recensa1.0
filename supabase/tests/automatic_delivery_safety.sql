BEGIN;

DO $test$
DECLARE
  rejected boolean := false;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);

  BEGIN
    PERFORM public.prepare_automatic_collection_message(gen_random_uuid());
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%Not authorized%' THEN
      rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT rejected THEN
    RAISE EXCEPTION 'FAIL: Authenticated user could prepare automatic message';
  END IF;

  rejected := false;

  BEGIN
    PERFORM public.claim_automatic_collection_message_delivery(
      gen_random_uuid(), gen_random_uuid(), gen_random_uuid()
    );
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%Not authorized%' THEN
      rejected := true;
    ELSE
      RAISE;
    END IF;
  END;

  IF NOT rejected THEN
    RAISE EXCEPTION 'FAIL: Authenticated user could claim automatic delivery';
  END IF;

  RAISE NOTICE 'PASS: Automatic delivery RPC authorization';
END;
$test$;

SELECT 'PASS: Automatic delivery authorization' AS test_result;

ROLLBACK;
