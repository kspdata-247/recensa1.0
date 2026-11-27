import type {
  mailAdmin,
  getGoogleAccessToken,
  sendGoogleMessage,
} from "./send-google";

import {
  executeAutomaticDelivery,
} from "./automatic-delivery-coordinator";

export type AutomaticWorkerDependencies = {
  enabled: boolean;
  mailAdmin: typeof mailAdmin;
  getGoogleAccessToken: typeof getGoogleAccessToken;
  sendGoogleMessage: typeof sendGoogleMessage;
};

export async function runAutomaticCollectionDelivery(
  caseId: string,
  connectionId: string,
  dependencies: AutomaticWorkerDependencies,
) {
  const {
    enabled,
    mailAdmin,
    getGoogleAccessToken,
    sendGoogleMessage,
  } = dependencies;
  // Independent production activation lock.
  if (!enabled) {
    return { status: "disabled" as const };
  }

  const admin = mailAdmin();

  const { data: preflight, error: preflightError } = await admin.rpc(
    "preview_automatic_delivery_preflight",
    { target_case_id: caseId },
  );

  if (preflightError || preflight?.[0]?.eligible !== true) {
    return { status: "blocked" as const };
  }

  // Resolve credentials before creating a delivery claim.
  const accessToken = await getGoogleAccessToken(connectionId);

  // Remove only stale, unclaimed automatic drafts.
  const { error: recoveryError } = await admin.rpc(
    "recover_stale_automatic_collection_draft",
    { target_case_id: caseId },
  );

  if (recoveryError) {
    return { status: "blocked" as const };
  }

  // Recover a valid draft left behind by an interrupted worker.
  const { data: existingDrafts, error: lookupError } = await admin
    .from("collection_message_drafts")
    .select("id,collection_message_deliveries(id)")
    .eq("case_id", caseId)
    .eq("origin", "automatic")
    .eq("status", "draft");

  if (lookupError || !existingDrafts) {
    return { status: "blocked" as const };
  }

  const unclaimedDrafts = existingDrafts.filter(
    (draft) =>
      Array.isArray(draft.collection_message_deliveries)
        ? draft.collection_message_deliveries.length === 0
        : draft.collection_message_deliveries === null,
  );

  // Never choose arbitrarily between multiple unclaimed drafts.
  if (unclaimedDrafts.length > 1) {
    return { status: "blocked" as const };
  }

  let draftId: string;

  if (unclaimedDrafts.length === 1) {
    draftId = unclaimedDrafts[0].id;
  } else {
    const { data: preparedId, error: draftError } = await admin.rpc(
      "prepare_automatic_collection_message",
      { target_case_id: caseId },
    );

    if (draftError || typeof preparedId !== "string") {
      return { status: "blocked" as const };
    }

    draftId = preparedId;
  }

  const { data: deliveryId, error: claimError } = await admin.rpc(
    "claim_automatic_collection_message_delivery",
    {
      target_case_id: caseId,
      target_draft_id: draftId,
      target_connection_id: connectionId,
    },
  );

  if (claimError || typeof deliveryId !== "string") {
    return { status: "blocked" as const };
  }

  let message: {
    from: string;
    to: string;
    subject: string;
    body: string;
  } | null = null;

  const status = await executeAutomaticDelivery({
    prepare: async () => {
      const { data: delivery, error: deliveryError } = await admin
        .from("collection_message_deliveries")
        .select("sender_email,recipient_email,organization_id")
        .eq("id", deliveryId)
        .eq("draft_id", draftId)
        .eq("case_id", caseId)
        .eq("connection_id", connectionId)
        .eq("origin", "automatic")
        .eq("status", "sending")
        .single();

      if (deliveryError || !delivery) {
        throw new Error("DELIVERY_UNAVAILABLE");
      }

      const { data: draft, error: messageError } = await admin
        .from("collection_message_drafts")
        .select("subject,body")
        .eq("id", draftId)
        .eq("case_id", caseId)
        .eq("organization_id", delivery.organization_id)
        .eq("origin", "automatic")
        .eq("status", "draft")
        .single();

      if (messageError || !draft) {
        throw new Error("DRAFT_UNAVAILABLE");
      }

      message = {
        from: delivery.sender_email,
        to: delivery.recipient_email,
        subject: draft.subject,
        body: draft.body,
      };

      const { data: valid, error: validationError } = await admin.rpc(
        "validate_claimed_automatic_delivery",
        { target_delivery_id: deliveryId },
      );

      if (validationError || valid !== true) {
        throw new Error("FINAL_VALIDATION_FAILED");
      }
    },

    send: async () => {
      if (!message) {
        throw new Error("MESSAGE_UNAVAILABLE");
      }

      return sendGoogleMessage({
        deliveryId,
        accessToken,
        ...message,
      });
    },

    complete: async (result) => {
      const { error } = await admin.rpc(
        "complete_collection_message_delivery",
        {
          target_delivery_id: deliveryId,
          target_status: result.status,
          target_gmail_message_id: result.messageId,
          target_gmail_thread_id: result.threadId,
          target_error_code: result.errorCode,
        },
      );

      if (error) {
        throw new Error("DELIVERY_COMPLETION_FAILED");
      }
    },
  });

  return { status, deliveryId };
}
