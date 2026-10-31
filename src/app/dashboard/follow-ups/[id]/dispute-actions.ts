"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getAuthorizedOrganization() {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) redirect("/login");

  const { data: memberships, error } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1);

  if (error || !memberships?.length) {
    throw new Error("Unable to verify company membership.");
  }

  const membership = memberships[0];

  if (!["owner", "admin"].includes(membership.role)) {
    throw new Error("You do not have permission to manage disputes.");
  }

  return {
    supabase,
    organizationId: membership.organization_id as string,
  };
}

function validateText(value: FormDataEntryValue | null, label: string) {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.trim().length > 5000
  ) {
    throw new Error(`${label} must contain 1 to 5000 characters.`);
  }

  return value.trim();
}

function refreshCase(caseId: string) {
  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/follow-ups");
  redirect(`/dashboard/follow-ups/${caseId}`);
}

export async function openDispute(formData: FormData) {
  const caseId = formData.get("case_id");
  const reason = validateText(formData.get("reason"), "Dispute reason");

  if (typeof caseId !== "string" || !UUID.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  const { supabase, organizationId } =
    await getAuthorizedOrganization();

  const { data: collectionCase, error: caseError } = await supabase
    .from("collection_cases")
    .select("id")
    .eq("id", caseId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (caseError || !collectionCase) {
    throw new Error("Collection case not found.");
  }

  const { error } = await supabase.rpc("open_invoice_dispute", {
    target_organization_id: organizationId,
    target_case_id: caseId,
    dispute_reason: reason,
  });

  if (error) throw new Error(error.message);

  refreshCase(caseId);
}

export async function resolveDispute(formData: FormData) {
  const caseId = formData.get("case_id");
  const disputeId = formData.get("dispute_id");
  const outcome = formData.get("resolution_status");
  const explanation = validateText(
    formData.get("resolution_explanation"),
    "Resolution explanation"
  );

  if (
    typeof caseId !== "string" ||
    !UUID.test(caseId) ||
    typeof disputeId !== "string" ||
    !UUID.test(disputeId)
  ) {
    throw new Error("Invalid dispute.");
  }

  if (outcome !== "resolved" && outcome !== "rejected") {
    throw new Error("Invalid dispute outcome.");
  }

  const { supabase, organizationId } =
    await getAuthorizedOrganization();

  const { data: dispute, error: disputeError } = await supabase
    .from("invoice_disputes")
    .select("id,case_id,status")
    .eq("id", disputeId)
    .eq("case_id", caseId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (disputeError || !dispute) {
    throw new Error("Dispute not found.");
  }

  if (!["open", "under_review"].includes(dispute.status)) {
    throw new Error("This dispute has already been finalized.");
  }

  const { data: updatedCaseId, error } = await supabase.rpc(
    "resolve_invoice_dispute",
    {
      target_organization_id: organizationId,
      target_dispute_id: disputeId,
      resolution_status: outcome,
      resolution_explanation: explanation,
    }
  );

  if (error) throw new Error(error.message);

  if (updatedCaseId !== caseId) {
    throw new Error("Unexpected collection case returned.");
  }

  refreshCase(caseId);
}
