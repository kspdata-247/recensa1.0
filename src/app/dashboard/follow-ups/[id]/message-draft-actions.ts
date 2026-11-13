"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getAuthorizedContext() {
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    redirect("/login");
  }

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
    throw new Error("You do not have permission to manage message drafts.");
  }

  return {
    supabase,
    organizationId: membership.organization_id as string,
  };
}

export async function saveMessageDraft(formData: FormData) {
  const caseId = formData.get("case_id");
  const draftId = formData.get("draft_id");
  const subject = formData.get("subject");
  const body = formData.get("body");

  if (typeof caseId !== "string" || !UUID_PATTERN.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (
    draftId !== null &&
    (typeof draftId !== "string" ||
      (draftId !== "" && !UUID_PATTERN.test(draftId)))
  ) {
    throw new Error("Invalid message draft.");
  }

  if (
    typeof subject !== "string" ||
    subject.trim().length < 1 ||
    subject.trim().length > 300 ||
    typeof body !== "string" ||
    body.trim().length < 1 ||
    body.trim().length > 20000
  ) {
    throw new Error("Enter a valid subject and message.");
  }

  const { supabase, organizationId } = await getAuthorizedContext();

  const { error } = await supabase.rpc("save_collection_message_draft", {
    target_organization_id: organizationId,
    target_case_id: caseId,
    target_draft_id: draftId || null,
    draft_subject: subject.trim(),
    draft_body: body.trim(),
  });

  if (error) {
    throw new Error(error.message);
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  redirect(`/dashboard/follow-ups/${caseId}`);
}

export async function approveMessageDraft(formData: FormData) {
  const caseId = formData.get("case_id");
  const draftId = formData.get("draft_id");

  if (typeof caseId !== "string" || !UUID_PATTERN.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (typeof draftId !== "string" || !UUID_PATTERN.test(draftId)) {
    throw new Error("Invalid message draft.");
  }

  const { supabase, organizationId } = await getAuthorizedContext();

  const { data, error } = await supabase.rpc("approve_collection_message_draft", {
    target_organization_id: organizationId,
    target_case_id: caseId,
    target_draft_id: draftId,
  });

  if (error) {
    throw new Error(error.message);
  }

  if (!data || data !== draftId) {
    throw new Error("Approval did not return the expected draft ID.");
  }

  const { data: verifiedDraft, error: verifyError } = await supabase
    .from("collection_message_drafts")
    .select("id,status,approved_at")
    .eq("organization_id", organizationId)
    .eq("case_id", caseId)
    .eq("id", draftId)
    .single();

  if (verifyError) {
    throw new Error(`Approval verification failed: ${verifyError.message}`);
  }

  if (verifiedDraft?.status !== "approved") {
    throw new Error(
      `Approval did not persist. Current status: ${verifiedDraft?.status ?? "missing"}`
    );
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  redirect(`/dashboard/follow-ups/${caseId}?approval=success#communication-desk`);
}


export async function deleteMessageDraft(formData: FormData) {
  const caseId = formData.get("case_id");
  const draftId = formData.get("draft_id");
  if (typeof caseId !== "string" || !UUID_PATTERN.test(caseId) ||
      typeof draftId !== "string" || !UUID_PATTERN.test(draftId)) {
    throw new Error("Invalid message draft or collection case.");
  }
  const { supabase, organizationId } = await getAuthorizedContext();
  const { error } = await supabase.rpc("delete_collection_message_draft", {
    target_organization_id: organizationId,
    target_case_id: caseId,
    target_draft_id: draftId,
  });
  if (error) throw new Error(error.message);
  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  redirect(`/dashboard/follow-ups/${caseId}`);
}
