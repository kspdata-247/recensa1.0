"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  getGoogleAccessToken,
  mailAdmin,
  sendGoogleMessage,
} from "@/lib/company-email/send-google";
import { runGoogleReplySync } from "@/lib/company-email/run-google-reply-sync";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function sendApprovedMessage(formData: FormData) {
  const caseId = String(formData.get("case_id") ?? "");
  const draftId = String(formData.get("draft_id") ?? "");

  if (!UUID.test(caseId) || !UUID.test(draftId)) {
    throw new Error("Invalid message request.");
  }

  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();

  if (!auth.user) {
    redirect("/login");
  }

  const { data: membership } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", auth.user.id)
    .in("role", ["owner", "admin"])
    .limit(1)
    .maybeSingle();

  if (!membership) {
    throw new Error("Not authorized to send messages.");
  }

  const organizationId = membership.organization_id;

  const { data: connection } = await supabase
    .from("company_email_connections")
    .select("id,email_address")
    .eq("organization_id", organizationId)
    .eq("provider", "google")
    .eq("status", "connected")
    .limit(1)
    .maybeSingle();

  if (!connection) {
    throw new Error("Connect a Google mailbox before sending.");
  }

  // Check incoming replies before claiming the one permitted send attempt.
  // An incomplete or failed sync must never permit an outgoing message.
  let syncStatus: string;

  try {
    const syncResult = await runGoogleReplySync(connection.id);
    syncStatus = syncResult.status;
  } catch {
    throw new Error(
      "Customer replies could not be checked. No message was sent. " +
        "Try synchronizing your mailbox from Company Email settings.",
    );
  }

  if (syncStatus !== "healthy") {
    throw new Error(
      "Customer reply checking is incomplete. No message was sent. " +
        "Complete mailbox synchronization before trying again.",
    );
  }

  // Obtain credentials before claiming delivery, so a refresh failure
  // does not consume the one permitted sending attempt.
  const accessToken = await getGoogleAccessToken(connection.id);

  const { data: deliveryId, error: claimError } = await supabase.rpc(
    "claim_collection_message_delivery",
    {
      target_organization_id: organizationId,
      target_case_id: caseId,
      target_draft_id: draftId,
      target_connection_id: connection.id,
    },
  );

  if (claimError || !deliveryId) {
    throw new Error(
      "Message could not be claimed. It may already have been sent or is no longer eligible.",
    );
  }

  const admin = mailAdmin();

  let gmailAttempted = false;
  let acceptedGmailMessageId: string | null = null;
  let acceptedGmailThreadId: string | null = null;

  try {
    const { data: draft, error: draftError } = await admin
      .from("collection_message_drafts")
      .select("subject,body,status")
      .eq("id", draftId)
      .eq("organization_id", organizationId)
      .eq("case_id", caseId)
      .single();

    const { data: delivery, error: deliveryError } = await admin
      .from("collection_message_deliveries")
      .select("sender_email,recipient_email")
      .eq("id", deliveryId)
      .eq("organization_id", organizationId)
      .single();

    if (
      draftError ||
      deliveryError ||
      !draft ||
      !delivery ||
      draft.status !== "approved"
    ) {
      throw new Error("MESSAGE_PREPARATION_FAILED");
    }

    // Recheck current collection eligibility immediately before Gmail.
    const { data: collectionCase, error: caseError } = await admin
      .from("collection_cases")
      .select("invoice_id,status")
      .eq("id", caseId)
      .eq("organization_id", organizationId)
      .single();

    if (
      caseError ||
      !collectionCase ||
      ["disputed", "resolved", "payment_promised"].includes(
        collectionCase.status,
      )
    ) {
      throw new Error("MESSAGE_PREPARATION_FAILED");
    }

    const [
      invoiceResult,
      disputeResult,
      commitmentResult,
    ] = await Promise.all([
      admin
        .from("invoices")
        .select("status,outstanding_amount")
        .eq("id", collectionCase.invoice_id)
        .eq("organization_id", organizationId)
        .single(),
      admin
        .from("invoice_disputes")
        .select("id")
        .eq("case_id", caseId)
        .eq("organization_id", organizationId)
        .in("status", ["open", "under_review"])
        .limit(1),
      admin
        .from("payment_commitments")
        .select("id")
        .eq("case_id", caseId)
        .eq("organization_id", organizationId)
        .eq("status", "pending")
        .limit(1),
    ]);

    if (
      invoiceResult.error ||
      !invoiceResult.data ||
      invoiceResult.data.status !== "open" ||
      Number(invoiceResult.data.outstanding_amount) <= 0 ||
      disputeResult.error ||
      (disputeResult.data?.length ?? 0) > 0 ||
      commitmentResult.error ||
      (commitmentResult.data?.length ?? 0) > 0
    ) {
      throw new Error("MESSAGE_PREPARATION_FAILED");
    }

    gmailAttempted = true;

    const gmailResult = await sendGoogleMessage({
      deliveryId,
      accessToken,
      from: delivery.sender_email,
      to: delivery.recipient_email,
      subject: draft.subject,
      body: draft.body,
    });

    acceptedGmailMessageId = gmailResult.messageId;
    acceptedGmailThreadId = gmailResult.threadId;

    const { error: completionError } = await admin.rpc(
      "complete_collection_message_delivery",
      {
        target_delivery_id: deliveryId,
        target_status: "sent",
        target_gmail_message_id: gmailResult.messageId,
        target_gmail_thread_id: acceptedGmailThreadId,
        target_error_code: null,
      },
    );

    if (completionError) {
      // Gmail has returned a message ID. Never attempt to send again.
      // Retry recording the accepted delivery once.
      console.error("Gmail accepted message; first recording attempt failed.");

      const { error: retryError } = await admin.rpc(
        "complete_collection_message_delivery",
        {
          target_delivery_id: deliveryId,
          target_status: "sent",
          target_gmail_message_id: gmailResult.messageId,
        target_gmail_thread_id: acceptedGmailThreadId,
          target_error_code: null,
        },
      );

      if (retryError) {
        console.error("Gmail acceptance could not be recorded.");
        throw new Error("GMAIL_OUTCOME_UNKNOWN");
      }
    }
  } catch (error) {
    const uncertain =
      gmailAttempted ||
      acceptedGmailMessageId !== null ||
      (error instanceof Error &&
        error.message === "GMAIL_OUTCOME_UNKNOWN");

    const { error: completionError } = await admin.rpc(
      "complete_collection_message_delivery",
      {
        target_delivery_id: deliveryId,
        target_status: uncertain ? "unknown" : "failed",
        target_gmail_message_id: acceptedGmailMessageId,
        target_gmail_thread_id: acceptedGmailThreadId,
        target_error_code: uncertain
          ? "outcome_unknown"
          : "preparation_failed",
      },
    );

    if (completionError) {
      console.error("Could not finalize delivery status.");
    }

    throw new Error(
      uncertain
        ? "Gmail delivery outcome is uncertain. Do not resend."
        : "Message was not sent.",
    );
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  redirect(`/dashboard/follow-ups/${caseId}?mail=sent`);
}
