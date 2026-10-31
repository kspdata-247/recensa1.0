"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function createPaymentCommitment(formData: FormData) {
  const caseId = formData.get("case_id");
  const amount = formData.get("amount");
  const date = formData.get("promised_date");
  const notes = formData.get("notes");

  if (typeof caseId !== "string" || !UUID.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (
    typeof amount !== "string" ||
    !/^\d{1,16}(?:\.\d{1,2})?$/.test(amount) ||
    !/[1-9]/.test(amount)
  ) {
    throw new Error("Enter a valid positive payment amount.");
  }

  if (
    typeof date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(Date.parse(`${date}T00:00:00Z`))
  ) {
    throw new Error("Enter a valid payment date.");
  }

  if (typeof notes !== "string" || notes.length > 5000) {
    throw new Error("Payment notes must not exceed 5000 characters.");
  }

  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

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
    throw new Error("You cannot record payment commitments.");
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

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .select("currency")
    .eq("id", collectionCase.invoice_id)
    .eq("organization_id", membership.organization_id)
    .single();

  if (invoiceError || !invoice) {
    throw new Error("Invoice not found.");
  }

  const { error: commitmentError } = await supabase.rpc(
    "record_payment_commitment",
    {
      target_organization_id: membership.organization_id,
      target_case_id: caseId,
      promised_amount: amount,
      promised_currency: invoice.currency,
      target_promised_date: date,
      commitment_notes: notes.trim() || null,
    }
  );

  if (commitmentError) {
    throw new Error(commitmentError.message);
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/follow-ups");
  redirect(`/dashboard/follow-ups/${caseId}`);
}

export async function updatePaymentCommitment(formData: FormData) {
  const caseId = formData.get("case_id");
  const commitmentId = formData.get("commitment_id");
  const outcome = formData.get("outcome");
  const notes = formData.get("outcome_notes");

  if (
    typeof caseId !== "string" ||
    !UUID.test(caseId) ||
    typeof commitmentId !== "string" ||
    !UUID.test(commitmentId)
  ) {
    throw new Error("Invalid payment commitment.");
  }

  if (
    outcome !== "fulfilled" &&
    outcome !== "missed" &&
    outcome !== "cancelled"
  ) {
    throw new Error("Invalid commitment outcome.");
  }

  if (
    typeof notes !== "string" ||
    notes.trim().length < 1 ||
    notes.trim().length > 5000
  ) {
    throw new Error("An explanation of 1 to 5000 characters is required.");
  }

  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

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
    throw new Error("You cannot update payment commitments.");
  }

  const { data: commitment, error: commitmentError } = await supabase
    .from("payment_commitments")
    .select("id,case_id,status")
    .eq("id", commitmentId)
    .eq("case_id", caseId)
    .eq("organization_id", membership.organization_id)
    .maybeSingle();

  if (commitmentError || !commitment) {
    throw new Error("Payment commitment not found.");
  }

  if (commitment.status !== "pending") {
    throw new Error("This commitment has already been finalized.");
  }

  const { data: updatedCaseId, error: updateError } = await supabase.rpc(
    "update_payment_commitment",
    {
      target_organization_id: membership.organization_id,
      target_commitment_id: commitmentId,
      target_status: outcome,
      outcome_notes: notes.trim(),
    }
  );

  if (updateError) {
    throw new Error(updateError.message);
  }

  if (updatedCaseId !== caseId) {
    throw new Error("Unexpected collection case returned.");
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/follow-ups");

  redirect(`/dashboard/follow-ups/${caseId}`);
}
