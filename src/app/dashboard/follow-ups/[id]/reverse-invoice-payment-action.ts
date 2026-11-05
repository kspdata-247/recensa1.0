"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function reverseInvoicePayment(formData: FormData) {
  const caseId = formData.get("case_id");
  const paymentId = formData.get("payment_id");
  const reason = formData.get("reason");
  const confirmed = formData.get("confirm_reversal");

  if (typeof caseId !== "string" || !UUID.test(caseId) ||
      typeof paymentId !== "string" || !UUID.test(paymentId)) {
    throw new Error("Invalid payment or collection case.");
  }

  if (typeof reason !== "string" ||
      reason.trim().length < 5 || reason.trim().length > 2000) {
    throw new Error("Enter a reversal reason of 5 to 2000 characters.");
  }

  if (confirmed !== "yes") {
    throw new Error("Confirm the reversal before proceeding.");
  }

  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();

  if (authError || !user) redirect("/login");

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1);

  if (membershipError || !memberships?.length) {
    throw new Error("Unable to verify company membership.");
  }

  const membership = memberships[0];

  if (!["owner", "admin"].includes(membership.role)) {
    throw new Error("You cannot reverse payments.");
  }

  const { data: collectionCase, error: caseError } = await supabase
    .from("collection_cases")
    .select("id,invoice_id")
    .eq("id", caseId)
    .eq("organization_id", membership.organization_id)
    .maybeSingle();

  if (caseError || !collectionCase) {
    throw new Error("Collection case not found.");
  }

  const { data: payment, error: paymentError } = await supabase
    .from("invoice_payments")
    .select("id")
    .eq("id", paymentId)
    .eq("invoice_id", collectionCase.invoice_id)
    .eq("organization_id", membership.organization_id)
    .maybeSingle();

  if (paymentError || !payment) {
    throw new Error("Payment does not belong to this case.");
  }

  const { error } = await supabase.rpc("reverse_invoice_payment", {
    target_organization_id: membership.organization_id,
    target_payment_id: paymentId,
    reversal_reason: reason.trim(),
  });

  if (error) throw new Error(error.message);

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/follow-ups");
  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/customers");

  redirect(`/dashboard/follow-ups/${caseId}`);
}
