"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function acknowledgeDeliveryFailure(formData: FormData) {
  const caseId = String(formData.get("case_id") ?? "");
  const deliveryId = String(formData.get("delivery_id") ?? "");

  if (!UUID.test(caseId) || !UUID.test(deliveryId)) {
    throw new Error("Invalid delivery recovery request.");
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
    throw new Error("Not authorized to resume follow-ups.");
  }

  const organizationId = memberships[0].organization_id;

  const { data: delivery, error: deliveryError } =
    await supabase
      .from("collection_message_deliveries")
      .select("id")
      .eq("id", deliveryId)
      .eq("organization_id", organizationId)
      .eq("case_id", caseId)
      .eq("origin", "automatic")
      .eq("status", "failed")
      .eq("error_code", "preparation_failed")
      .is("gmail_message_id", null)
      .is("gmail_thread_id", null)
      .not("completed_at", "is", null)
      .maybeSingle();

  if (deliveryError || !delivery) {
    throw new Error("This delivery is not eligible for recovery.");
  }

  const casePath = `/dashboard/follow-ups/${caseId}`;

  const { data: acknowledged, error: acknowledgementError } =
    await supabase.rpc("acknowledge_automatic_delivery_failure", {
      target_organization_id: organizationId,
      target_delivery_id: delivery.id,
    });

  if (
    acknowledgementError ||
    typeof acknowledged !== "boolean"
  ) {
    console.error("Delivery failure acknowledgement failed.");

    redirect(
      `${casePath}?verification=recording_failed#communication-desk`
    );
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/follow-ups");
  revalidatePath(casePath);

  redirect(`${casePath}#communication-desk`);
}
