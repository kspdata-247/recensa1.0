import "server-only";

import { mailAdmin } from "./send-google";
import {
  getGmailProfile,
  getGmailThread,
  gmailHeader,
  gmailTextBody,
} from "./read-google";

type TrackedDelivery = {
  id: string;
  case_id: string;
  gmail_thread_id: string;
  recipient_email: string;
  completed_at: string | null;
};

function normalizeEmail(value: string): string {
  const match = value.match(/<([^<>]+@[^<>]+)>/);
  return (match?.[1] ?? value).trim().toLowerCase();
}

export async function scanTrackedGmailThreads(
  connectionId: string,
  changedThreadIds?: ReadonlySet<string>,
  lastFullScanAt?: string | null,
  renewLease?: () => Promise<void>,
) {
  const admin = mailAdmin();

  const { data: connection, error: connectionError } = await admin
    .from("company_email_connections")
    .select("id,organization_id,email_address,status,gmail_read_enabled")
    .eq("id", connectionId)
    .single();

  if (
    connectionError ||
    !connection ||
    connection.status !== "connected" ||
    !connection.gmail_read_enabled
  ) {
    throw new Error("GMAIL_CONNECTION_NOT_READY");
  }

  const profile = await getGmailProfile(connectionId);

  if (
    profile.emailAddress.toLowerCase() !==
    connection.email_address.toLowerCase()
  ) {
    throw new Error("GMAIL_MAILBOX_MISMATCH");
  }

  // Read a fixed snapshot boundary using keyset pagination.
  const tracked: TrackedDelivery[] = [];
  const pageSize = 500;
  const scanStartedAt = new Date().toISOString();
  let cursorCompletedAt: string | null = null;
  let cursorId: string | null = null;

  while (true) {
    if (renewLease) await renewLease();

    let query = admin
      .from("collection_message_deliveries")
      .select("id,case_id,gmail_thread_id,recipient_email,completed_at")
      .eq("connection_id", connectionId)
      .eq("organization_id", connection.organization_id)
      .eq("status", "sent")
      .not("gmail_thread_id", "is", null)
      .not("completed_at", "is", null)
      .lte("completed_at", scanStartedAt)
      .order("completed_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(pageSize);

    if (cursorCompletedAt && cursorId) {
      query = query.or(
        `completed_at.lt.${cursorCompletedAt},and(completed_at.eq.${cursorCompletedAt},id.lt.${cursorId})`,
      );
    }

    const { data, error } = await query;

    if (error) {
      throw new Error("GMAIL_DELIVERIES_UNAVAILABLE");
    }

    const batch = (data ?? []) as TrackedDelivery[];
    tracked.push(...batch);

    if (batch.length < pageSize) break;

    const last = batch[batch.length - 1];
    cursorCompletedAt = last.completed_at;
    cursorId = last.id;
  }

  const threads = new Map<string, TrackedDelivery[]>();

  for (const delivery of tracked) {
    const entries = threads.get(delivery.gmail_thread_id) ?? [];
    entries.push(delivery);
    threads.set(delivery.gmail_thread_id, entries);
  }

  let repliesFound = 0;
  let threadsChecked = 0;

  for (const [threadId, entries] of threads) {
    // Incremental runs inspect only tracked threads changed in Gmail.
    if (changedThreadIds && !changedThreadIds.has(threadId)) {
      const watermark = lastFullScanAt
        ? Date.parse(lastFullScanAt)
        : NaN;

      const newlyTracked = entries.some((entry) => {
        if (!entry.completed_at) return false;
        const completed = Date.parse(entry.completed_at);
        return !Number.isFinite(watermark) ||
          (Number.isFinite(completed) && completed >= watermark);
      });

      if (!newlyTracked) continue;
    }

    if (new Set(entries.map((entry) => entry.case_id)).size !== 1) {
      throw new Error("GMAIL_AMBIGUOUS_THREAD");
    }

    if (renewLease) await renewLease();
    const thread = await getGmailThread(connectionId, threadId);
    threadsChecked++;

    for (const message of thread.messages ?? []) {
      const sender = normalizeEmail(gmailHeader(message, "From") ?? "");

      if (
        !entries.some(
          (entry) => normalizeEmail(entry.recipient_email) === sender,
        )
      ) {
        continue;
      }

      const receivedAt = Number(message.internalDate);

      if (!Number.isFinite(receivedAt) || receivedAt <= 0) {
        continue;
      }

      // Only accept messages arriving after a tracked reminder was sent.
      const followsReminder = entries.some((entry) => {
        if (normalizeEmail(entry.recipient_email) !== sender) return false;
        if (!entry.completed_at) return false;

        const sentAt = Date.parse(entry.completed_at);
        return Number.isFinite(sentAt) && receivedAt > sentAt;
      });

      if (!followsReminder) continue;

      const { error } = await admin.rpc("record_customer_email_reply", {
        target_connection_id: connectionId,
        target_gmail_message_id: message.id,
        target_gmail_thread_id: threadId,
        target_sender_email: sender,
        target_subject: gmailHeader(message, "Subject"),
        target_body_text: gmailTextBody(message),
        target_received_at: new Date(receivedAt).toISOString(),
      });

      if (error) {
        throw new Error("GMAIL_REPLY_STORAGE_FAILED");
      }

      repliesFound++;
    }
  }

  return {
    historyId: profile.historyId,
    threadsChecked,
    repliesProcessed: repliesFound,
  };
}

import { getGmailHistory } from "./read-google";

export async function getChangedGmailThreads(
  connectionId: string,
  startHistoryId: string,
  renewLease?: () => Promise<void>,
): Promise<{ threadIds: string[]; historyId: string }> {
  const threadIds = new Set<string>();
  let pageToken: string | undefined;
  let latestHistoryId = startHistoryId;

  do {
    if (renewLease) await renewLease();
    const page = await getGmailHistory(
      connectionId,
      startHistoryId,
      pageToken,
    );

    for (const event of page.history ?? []) {
      for (const added of event.messagesAdded ?? []) {
        if (added.message.threadId) {
          threadIds.add(added.message.threadId);
        }
      }
    }

    if (page.historyId) {
      latestHistoryId = page.historyId;
    }

    pageToken = page.nextPageToken;
  } while (pageToken);

  return {
    threadIds: [...threadIds],
    historyId: latestHistoryId,
  };
}

export async function getTrackedGmailThreadBatch(
  connectionId: string,
  afterThreadId: string | null,
  scanStartedAt: string,
  limit = 25,
): Promise<string[]> {
  const admin = mailAdmin();

  const { data, error } = await admin.rpc(
    "list_tracked_gmail_threads",
    {
      target_connection_id: connectionId,
      target_after_thread_id: afterThreadId,
      target_scan_started_at: scanStartedAt,
      target_limit: limit,
    },
  );

  if (error) throw new Error("GMAIL_THREAD_BATCH_UNAVAILABLE");

  return (data ?? []).map(
    (row: { gmail_thread_id: string }) => row.gmail_thread_id,
  );
}

export async function processTrackedGmailThread(
  connectionId: string,
  threadId: string,
  entries: TrackedDelivery[],
): Promise<number> {
  const admin = mailAdmin();

  if (new Set(entries.map((entry) => entry.case_id)).size !== 1) {
    throw new Error("GMAIL_AMBIGUOUS_THREAD");
  }

  // An inaccessible tracked thread cannot be verified.
  // Keep synchronization incomplete rather than silently skipping it.
  const thread = await getGmailThread(connectionId, threadId);
  let repliesFound = 0;

  for (const message of thread.messages ?? []) {
    const sender = normalizeEmail(gmailHeader(message, "From") ?? "");

    const receivedAt = Number(message.internalDate);
    if (!Number.isFinite(receivedAt) || receivedAt <= 0) continue;

    const followsReminder = entries.some((entry) => {
      if (normalizeEmail(entry.recipient_email) !== sender) return false;
      if (!entry.completed_at) return false;
      const sentAt = Date.parse(entry.completed_at);
      return Number.isFinite(sentAt) && receivedAt > sentAt;
    });

    if (!followsReminder) continue;

    const { error } = await admin.rpc("record_customer_email_reply", {
      target_connection_id: connectionId,
      target_gmail_message_id: message.id,
      target_gmail_thread_id: threadId,
      target_sender_email: sender,
      target_subject: gmailHeader(message, "Subject"),
      target_body_text: gmailTextBody(message),
      target_received_at: new Date(receivedAt).toISOString(),
    });

    if (error) throw new Error("GMAIL_REPLY_STORAGE_FAILED");
    repliesFound++;
  }

  return repliesFound;
}

export async function processGmailReplyBatch(
  connectionId: string,
  leaseId: string,
  checkpointThreadId: string | null,
  checkpointStartedAt: string | null,
  renewLease: () => Promise<void>,
) {
  const admin = mailAdmin();
  const scanStartedAt = checkpointStartedAt ?? new Date().toISOString();

  const threadIds = await getTrackedGmailThreadBatch(
    connectionId,
    checkpointThreadId,
    scanStartedAt,
    10,
  );

  let repliesProcessed = 0;

  for (const threadId of threadIds) {
    await renewLease();

    const { data: deliveryRows, error: deliveryError } = await admin.rpc(
      "list_tracked_gmail_thread_deliveries",
      {
        target_connection_id: connectionId,
        target_thread_id: threadId,
        target_scan_started_at: scanStartedAt,
      },
    );

    if (deliveryError) {
      throw new Error("GMAIL_THREAD_DELIVERIES_UNAVAILABLE");
    }

    const entries = (deliveryRows ?? []) as TrackedDelivery[];

    if (entries.length === 0) {
      throw new Error("GMAIL_THREAD_DELIVERIES_MISSING");
    }

    const { data: deliveryCount, error: countError } = await admin.rpc(
      "count_tracked_gmail_thread_deliveries",
      {
        target_connection_id: connectionId,
        target_thread_id: threadId,
        target_scan_started_at: scanStartedAt,
      },
    );

    if (countError || deliveryCount == null) {
      throw new Error("GMAIL_THREAD_DELIVERY_COUNT_FAILED");
    }

    if (Number(deliveryCount) > 500) {
      throw new Error("GMAIL_THREAD_DELIVERY_LIMIT_EXCEEDED");
    }

    if (entries.length !== Number(deliveryCount)) {
      throw new Error("GMAIL_THREAD_DELIVERIES_INCOMPLETE");
    }

    repliesProcessed += await processTrackedGmailThread(
      connectionId,
      threadId,
      entries,
    );

    const { data: saved, error } = await admin.rpc(
      "checkpoint_gmail_reply_sync",
      {
        target_connection_id: connectionId,
        target_lease_id: leaseId,
        target_scan_started_at: scanStartedAt,
        target_thread_id: threadId,
      },
    );

    if (error || saved !== true) {
      throw new Error("GMAIL_SYNC_CHECKPOINT_FAILED");
    }
  }

  const lastThreadId = threadIds.at(-1) ?? checkpointThreadId;

  // Check for remaining threads rather than inferring completion
  // from a full batch.
  const remaining = await getTrackedGmailThreadBatch(
    connectionId,
    lastThreadId,
    scanStartedAt,
    1,
  );

  return {
    complete: remaining.length === 0,
    scanStartedAt,
    lastThreadId,
    threadsChecked: threadIds.length,
    repliesProcessed,
  };
}

export async function processPendingGmailReplyThreads(
  connectionId: string,
  leaseId: string,
  renewLease: () => Promise<void>,
  limit = 5,
): Promise<{ threadsChecked: number; repliesProcessed: number; remaining: boolean }> {
  const admin = mailAdmin();

  const { data: pending, error: pendingError } = await admin.rpc(
    "list_pending_gmail_reply_threads",
    {
      target_connection_id: connectionId,
      target_lease_id: leaseId,
      target_limit: limit,
    },
  );

  if (pendingError) {
    throw new Error("GMAIL_PENDING_THREADS_UNAVAILABLE");
  }

  let threadsChecked = 0;
  let repliesProcessed = 0;

  for (const item of pending ?? []) {
    await renewLease();

    const scanBoundary = new Date().toISOString();

    const { data: deliveries, error: deliveryError } = await admin.rpc(
      "list_tracked_gmail_thread_deliveries",
      {
        target_connection_id: connectionId,
        target_thread_id: item.gmail_thread_id,
        target_scan_started_at: scanBoundary,
      },
    );

    if (deliveryError) {
      throw new Error("GMAIL_PENDING_THREAD_DELIVERIES_FAILED");
    }

    const entries = (deliveries ?? []) as TrackedDelivery[];

    const { data: count, error: countError } = await admin.rpc(
      "count_tracked_gmail_thread_deliveries",
      {
        target_connection_id: connectionId,
        target_thread_id: item.gmail_thread_id,
        target_scan_started_at: scanBoundary,
      },
    );

    if (countError || count == null) {
      throw new Error("GMAIL_PENDING_THREAD_COUNT_FAILED");
    }

    if (Number(count) > 500 || entries.length !== Number(count)) {
      throw new Error("GMAIL_PENDING_THREAD_DELIVERIES_INCOMPLETE");
    }

    if (entries.length > 0) {
      repliesProcessed += await processTrackedGmailThread(
        connectionId,
        item.gmail_thread_id,
        entries,
      );
    }

    const { data: acknowledged, error: acknowledgeError } = await admin.rpc(
      "complete_gmail_reply_thread",
      {
        target_connection_id: connectionId,
        target_lease_id: leaseId,
        target_thread_id: item.gmail_thread_id,
        target_queued_at: item.queued_at,
      },
    );

    if (acknowledgeError || acknowledged !== true) {
      throw new Error("GMAIL_THREAD_ACKNOWLEDGEMENT_FAILED");
    }

    threadsChecked++;
  }

  const { data: remainingRows, error: remainingError } = await admin.rpc(
    "list_pending_gmail_reply_threads",
    {
      target_connection_id: connectionId,
      target_lease_id: leaseId,
      target_limit: 1,
    },
  );

  if (remainingError) {
    throw new Error("GMAIL_PENDING_THREAD_CHECK_FAILED");
  }

  return {
    threadsChecked,
    repliesProcessed,
    remaining: (remainingRows ?? []).length > 0,
  };
}

export async function ingestGmailHistoryPage(
  connectionId: string,
  leaseId: string,
  startHistoryId: string,
  pageToken: string | null,
  renewLease: () => Promise<void>,
): Promise<{ complete: boolean; nextPageToken: string | null }> {
  await renewLease();

  const page = await getGmailHistory(
    connectionId,
    startHistoryId,
    pageToken ?? undefined,
  );

  const threadIds = [
    ...new Set(
      (page.history ?? []).flatMap((event) =>
        (event.messagesAdded ?? [])
          .map((added) => added.message.threadId)
          .filter((id): id is string => Boolean(id)),
      ),
    ),
  ];

  const nextPageToken = page.nextPageToken ?? null;
  const admin = mailAdmin();

  const { data: saved, error } = await admin.rpc(
    "enqueue_gmail_reply_history_page",
    {
      target_connection_id: connectionId,
      target_lease_id: leaseId,
      target_thread_ids: threadIds,
      target_next_page_token: nextPageToken,
      target_history_id: page.historyId ?? startHistoryId,
    },
  );

  if (error || saved !== true) {
    throw new Error("GMAIL_HISTORY_PAGE_CHECKPOINT_FAILED");
  }

  return {
    complete: nextPageToken === null,
    nextPageToken,
  };
}
