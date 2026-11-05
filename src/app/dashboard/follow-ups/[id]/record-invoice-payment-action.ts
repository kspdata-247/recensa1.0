"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function recordInvoicePayment(formData: FormData) {
  const caseId = formData.get("case_id");
  const amount = formData.get("amount");
  const paymentDate = formData.get("payment_date");
  const reference = formData.get("payment_reference");
  const notes = formData.get("notes");
  const confirmed = formData.get("balance_confirmed");

  if (typeof caseId !== "string" || !UUID.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (
    typeof amount !== "string" ||
    !/^\\d{1,16}(?:\\.\\d{1,2})?$/.test(amount) ||
    !/[1-9]/.test(amount)
  ) {
    throw new Error("Enter a valid positive payment amount.");
  }

  if (
    typeof paymentDate !== "string" ||
    !/^\\d{4}-\\d{2}-\\d{2}$/.test(paymentDate) ||
    Number.isNaN(Date.parse(paymentDate + "T00:00:00Z")) ||
    paymentDate > new Date().toISOString().slice(0, 10)
  ) {
    throw new Error("Enter a valid payment date.");
  }

  if (
    typeof reference !== "string" ||
    reference.trim().length < 1 ||
    reference.trim().length > 200
  ) {
    throw new Error("A unique payment reference is required.");
  }

  if (typeof notes !== "string" || notes.length > 5000) {
    throw new Error("Payment notes are too long.");
  }

  if (confirmed !== "yes") {
    throw new Error("Confirm the payment is not already included in the balance.");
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
    throw new Error("You cannot record payments.");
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

  const { error } = await supabase.rpc("record_invoice_payment", {
    target_organization_id: membership.organization_id,
    target_invoice_id: collectionCase.invoice_id,
    payment_amount: amount,
    target_payment_date: paymentDate,
    target_reference: reference.trim(),
    payment_notes: notes.trim() || null,
  });

  if (error) throw new Error(error.message);

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/follow-ups");
  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/customers");

  redirect(`/dashboard/follow-ups/${caseId}`);
}
