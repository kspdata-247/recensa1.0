import "server-only";

import { mailAdmin } from "./send-google";
import { GmailApiError, getGmailProfile } from "./read-google";
import {
  ingestGmailHistoryPage,
  processGmailReplyBatch,
  processPendingGmailReplyThreads,
} from "./sync-google-replies";

export async function runGoogleReplySync(connectionId: string) {
  const admin = mailAdmin();

  const { data: claims, error: claimError } = await admin.rpc(
    "claim_gmail_reply_sync",
    { target_connection_id: connectionId },
  );

  if (claimError) throw new Error("GMAIL_SYNC_CLAIM_FAILED");

  const claim = claims?.[0];

  if (!claim) {
    return { status: "not_claimed" as const };
  }

  const leaseId = claim.lease_id as string;
  const previousHistoryId = claim.previous_history_id as string | null;
  const lastSuccessAt = claim.last_success_at as string | null;
  const checkpointThreadId = claim.checkpoint_thread_id as string | null;
  const checkpointStartedAt = claim.checkpoint_started_at as string | null;
  const checkpointHistoryId = claim.checkpoint_history_id as string | null;
  const historyStartId = claim.history_start_id as string | null;
  const historyPageToken = claim.history_page_token as string | null;
  const historyPagesComplete = claim.history_pages_complete as boolean;

  // Leave time for error handling before the hosting runtime terminates.
  const deadline = Date.now() + 45_000;

  const renewLease = async () => {
    if (Date.now() >= deadline) {
      throw new Error("GMAIL_SYNC_TIME_BUDGET_EXCEEDED");
    }

    const { data, error } = await admin.rpc("renew_gmail_reply_sync", {
      target_connection_id: connectionId,
      target_lease_id: leaseId,
    });

    if (error || data !== true) {
      throw new Error("GMAIL_SYNC_LEASE_LOST");
    }
  };

  let historyId = previousHistoryId;
  let threadsChecked = 0;
  let repliesProcessed = 0;
  let fullScan = false;

  try {
    let needsFullScan =
      (!previousHistoryId && !historyStartId) ||
      Boolean(checkpointHistoryId);

    if (!needsFullScan && previousHistoryId && !historyStartId) {
      // A new incremental cycle starts from the last committed cursor.
      const { data: initialized, error } = await admin.rpc(
        "initialize_gmail_history_sync",
        {
          target_connection_id: connectionId,
          target_lease_id: leaseId,
          target_start_history_id: previousHistoryId,
        },
      );

      if (error || !initialized?.[0]) {
        throw new Error("GMAIL_HISTORY_INITIALIZATION_FAILED");
      }
    }

    if (needsFullScan) {
      // Store the starting history position before processing threads.
      // Resume from the same snapshot after a partial batch.
      const startingProfile = checkpointHistoryId
        ? null
        : await getGmailProfile(connectionId);

      const { data: initialized, error: initError } = await admin.rpc(
        "initialize_gmail_reply_scan",
        {
          target_connection_id: connectionId,
          target_lease_id: leaseId,
          target_history_id:
            checkpointHistoryId ?? startingProfile?.historyId,
          target_scan_started_at:
            checkpointStartedAt ?? new Date().toISOString(),
        },
      );

      if (initError || !initialized?.[0]) {
        throw new Error("GMAIL_SCAN_INITIALIZATION_FAILED");
      }

      const batch = await processGmailReplyBatch(
        connectionId,
        leaseId,
        checkpointThreadId,
        initialized[0].scan_started_at,
        renewLease,
      );

      threadsChecked = batch.threadsChecked;
      repliesProcessed = batch.repliesProcessed;

      if (!batch.complete) {
        const { data: paused, error: pauseError } = await admin.rpc(
          "pause_gmail_reply_sync",
          {
            target_connection_id: connectionId,
            target_lease_id: leaseId,
          },
        );

        if (pauseError || paused !== true) {
          throw new Error("GMAIL_SYNC_PAUSE_FAILED");
        }

        return {
          status: "partial" as const,
          threadsChecked,
          repliesProcessed,
        };
      }

      // Recovery can leave previously discovered threads queued.
      // Process them before marking the full scan successful.
      const queue = await processPendingGmailReplyThreads(
        connectionId,
        leaseId,
        renewLease,
        5,
      );

      threadsChecked += queue.threadsChecked;
      repliesProcessed += queue.repliesProcessed;

      if (queue.remaining) {
        const { data: paused, error: pauseError } = await admin.rpc(
          "pause_gmail_reply_sync",
          {
            target_connection_id: connectionId,
            target_lease_id: leaseId,
          },
        );

        if (pauseError || paused !== true) {
          throw new Error("GMAIL_SYNC_PAUSE_FAILED");
        }

        return {
          status: "partial" as const,
          threadsChecked,
          repliesProcessed,
        };
      }

      fullScan = true;
      historyId = initialized[0].scan_history_id;
    } else {
      const startId = historyStartId ?? previousHistoryId;

      if (!startId) {
        throw new Error("GMAIL_HISTORY_START_MISSING");
      }

      let pagesComplete = historyPagesComplete;

      if (!pagesComplete) {
        try {
          const page = await ingestGmailHistoryPage(
            connectionId,
            leaseId,
            startId,
            historyPageToken,
            renewLease,
          );
          pagesComplete = page.complete;
        } catch (error) {
          if (
            error instanceof GmailApiError &&
            error.code === "HISTORY_NOT_FOUND"
          ) {
            const { data: recovered, error: recoveryError } =
              await admin.rpc("begin_gmail_history_recovery", {
                target_connection_id: connectionId,
                target_lease_id: leaseId,
              });

            if (recoveryError || recovered !== true) {
              throw new Error("GMAIL_HISTORY_RECOVERY_TRANSITION_FAILED");
            }

            return {
              status: "recovery_required" as const,
              threadsChecked,
              repliesProcessed,
            };
          }
          throw error;
        }
      }

      const queue = await processPendingGmailReplyThreads(
        connectionId,
        leaseId,
        renewLease,
        5,
      );

      threadsChecked = queue.threadsChecked;
      repliesProcessed = queue.repliesProcessed;

      if (!pagesComplete || queue.remaining) {
        const { data: paused, error } = await admin.rpc(
          "pause_gmail_reply_sync",
          {
            target_connection_id: connectionId,
            target_lease_id: leaseId,
          },
        );

        if (error || paused !== true) {
          throw new Error("GMAIL_SYNC_PAUSE_FAILED");
        }

        return {
          status: "partial" as const,
          threadsChecked,
          repliesProcessed,
        };
      }

      const { data: state, error: stateError } = await admin
        .from("gmail_reply_sync_state")
        .select("history_target_id")
        .eq("connection_id", connectionId)
        .single();

      if (stateError || !state?.history_target_id) {
        throw new Error("GMAIL_HISTORY_TARGET_MISSING");
      }

      historyId = state.history_target_id;

    }

    const { data: completed, error: completionError } = await admin.rpc(
      "complete_gmail_reply_sync",
      {
        target_connection_id: connectionId,
        target_lease_id: leaseId,
        target_history_id: historyId,
        target_error_code: null,
        target_full_scan: fullScan,
      },
    );

    if (completionError || completed !== true) {
      throw new Error("GMAIL_SYNC_COMPLETION_FAILED");
    }

    return {
      status: "healthy" as const,
      threadsChecked,
      repliesProcessed,
    };
  } catch (error) {
    const errorCode =
      error instanceof GmailApiError
        ? error.code
        : error instanceof Error
          ? error.message.slice(0, 100)
          : "GMAIL_SYNC_UNKNOWN_ERROR";

    await admin.rpc("complete_gmail_reply_sync", {
      target_connection_id: connectionId,
      target_lease_id: leaseId,
      target_history_id: historyId,
      target_error_code: errorCode,
    });

    throw error;
  }
}
