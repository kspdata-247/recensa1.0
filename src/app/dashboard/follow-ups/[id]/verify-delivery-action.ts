"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { mailAdmin } from "@/lib/company-email/send-google";
import { verifyGoogleDelivery } from "@/lib/company-email/verify-google-delivery";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function verifyPreviousDelivery(formData: FormData) {
  const caseId = String(formData.get("case_id") ?? "");
  const deliveryId = String(formData.get("delivery_id") ?? "");

  if (!UUID.test(caseId) || !UUID.test(deliveryId)) {
    throw new Error("Invalid delivery verification request.");
  }

  const supabase = await createClient();
  const { data: auth, error: authError } =
    await supabase.auth.getUser();

  if (authError || !auth.user) {
    redirect("/login");
  }

  const { data: memberships, error: membershipError } =
    await supabase
      .from("organization_members")
      .select("organization_id,role")
      .eq("user_id", auth.user.id)
      .limit(2);

  if (
    membershipError ||
    memberships?.length !== 1 ||
    !["owner", "admin"].includes(memberships[0].role)
  ) {
    throw new Error("Not authorized to verify deliveries.");
  }

  const organizationId = memberships[0].organization_id;
  const admin = mailAdmin();

  const { data: delivery, error: deliveryError } =
    await admin
      .from("collection_message_deliveries")
      .select(
        "id,draft_id,connection_id,status,sender_email,recipient_email,requested_at",
      )
      .eq("id", deliveryId)
      .eq("organization_id", organizationId)
      .eq("case_id", caseId)
      .maybeSingle();

  if (deliveryError || !delivery) {
    throw new Error("Delivery could not be found.");
  }

  const casePath = `/dashboard/follow-ups/${caseId}`;

  if (delivery.status === "sent") {
    revalidatePath(casePath);
    redirect(`${casePath}?verification=already_verified#communication-desk`);
  }

  if (!["sending", "unknown"].includes(delivery.status)) {
    throw new Error("This delivery is not eligible for verification.");
  }

  const requestedAt = Date.parse(delivery.requested_at);

  if (
    !Number.isFinite(requestedAt) ||
    Date.now() - requestedAt < 10 * 60 * 1000
  ) {
    redirect(`${casePath}?verification=too_recent#communication-desk`);
  }

  const [connectionResult, draftResult] = await Promise.all([
    admin
      .from("company_email_connections")
      .select("id,email_address")
      .eq("id", delivery.connection_id)
      .eq("organization_id", organizationId)
      .eq("provider", "google")
      .eq("status", "connected")
      .eq("gmail_read_enabled", true)
      .maybeSingle(),

    admin
      .from("collection_message_drafts")
      .select("subject,body")
      .eq("id", delivery.draft_id)
      .eq("organization_id", organizationId)
      .eq("case_id", caseId)
      .maybeSingle(),
  ]);

  const connection = connectionResult.data;
  const draft = draftResult.data;

  if (
    connectionResult.error ||
    !connection ||
    connection.email_address.trim().toLowerCase() !==
      delivery.sender_email.trim().toLowerCase()
  ) {
    redirect(`${casePath}?verification=mailbox_unavailable#communication-desk`);
  }

  if (draftResult.error || !draft) {
    throw new Error("Original message could not be retrieved.");
  }

  const verification = await verifyGoogleDelivery({
    deliveryId: delivery.id,
    connectionId: delivery.connection_id,
    senderEmail: delivery.sender_email,
    recipientEmail: delivery.recipient_email,
    requestedAt: delivery.requested_at,
    subject: draft.subject,
    body: draft.body,
  });

  if (verification.status !== "verified") {
    redirect(`${casePath}?verification=unconfirmed#communication-desk`);
  }

  const { data: reconciled, error: reconciliationError } =
    await admin.rpc("reconcile_verified_collection_delivery", {
      target_delivery_id: delivery.id,
      target_organization_id: organizationId,
      target_connection_id: delivery.connection_id,
      target_gmail_message_id: verification.messageId,
      target_gmail_thread_id: verification.threadId,
      target_sent_at: verification.sentAt,
    });

  if (reconciliationError) {
    console.error("Verified delivery could not be reconciled.");
    redirect(`${casePath}?verification=recording_failed#communication-desk`);
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/follow-ups");
  revalidatePath(casePath);

  redirect(
    `${casePath}?verification=${
      reconciled === true ? "verified" : "unchanged"
    }#communication-desk`,
  );
}
