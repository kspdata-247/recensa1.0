BEGIN;

ALTER TABLE public.collection_automation_queue
ADD COLUMN last_inspected_at timestamptz;

CREATE INDEX collection_automation_queue_fairness_idx
ON public.collection_automation_queue (
    last_inspected_at ASC NULLS FIRST,
    queued_at ASC,
    case_id ASC
)
WHERE state = 'candidate';

COMMIT;
