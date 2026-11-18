"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function reviewCustomerReply(
  _previousState: { error: string },
  formData: FormData,
): Promise<{ error: string }> {
  try {
    const replyId = formData.get("reply_id");

    if (typeof replyId !== "string" || !UUID_PATTERN.test(replyId)) {
      throw new Error("Invalid customer reply.");
    }

    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      redirect("/login");
    }

    const { data: reply, error: replyError } = await supabase
      .from("customer_email_replies")
      .select("id,case_id,review_status")
      .eq("id", replyId)
      .maybeSingle();

    if (replyError || !reply) {
      throw new Error("Customer reply not found.");
    }

    if (reply.review_status !== "pending") {
      throw new Error("This reply has already been reviewed.");
    }

    const outcome = formData.get("outcome");
    const note = formData.get("note");

    if (
      outcome !== "general_response" &&
      outcome !== "payment_inquiry" &&
      outcome !== "payment_discussion" &&
      outcome !== "dispute"
    ) {
      throw new Error("Select a valid review outcome.");
    }

    if (typeof note !== "string" || !note.trim() || note.trim().length > 5000) {
      throw new Error("A review note of 1 to 5000 characters is required.");
    }

    const relatedRecord = formData.get("related_record_id");
    const requiresRelatedRecord =
      outcome === "payment_discussion" || outcome === "dispute";

    if (
      requiresRelatedRecord &&
      (typeof relatedRecord !== "string" ||
        !UUID_PATTERN.test(relatedRecord))
    ) {
      throw new Error(
        "Select the payment commitment or dispute associated with this reply."
      );
    }

    if (
      !requiresRelatedRecord &&
      typeof relatedRecord === "string" &&
      relatedRecord.trim() !== ""
    ) {
      throw new Error("This review outcome does not require a related record.");
    }

    const { data: reviewed, error: reviewError } = await supabase.rpc(
      "review_customer_email_reply",
      {
        target_reply_id: replyId,
        target_outcome: outcome,
        target_note: note.trim(),
        target_related_record_id: requiresRelatedRecord
          ? relatedRecord
          : null,
      },
    );

    if (reviewError || reviewed !== true) {
      throw new Error(
        reviewError?.message ?? "Unable to review customer reply."
      );
    }

    revalidatePath("/dashboard/replies");
    revalidatePath("/dashboard/follow-ups");
    revalidatePath(`/dashboard/follow-ups/${reply.case_id}`);
  } catch (error) {
    return {
      error: error instanceof Error &&
        (error.message.startsWith("Select ") ||
         error.message.startsWith("A review note") ||
         error.message.startsWith("This review outcome") ||
         error.message.startsWith("This reply has already"))
        ? error.message
        : "Unable to complete review. Please check your selections and try again.",
    };
  }

  redirect("/dashboard/replies");
}
