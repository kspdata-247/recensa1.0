"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function recordCaseActivity(formData: FormData) {
  const caseId = formData.get("case_id");
  const activityType = formData.get("activity_type");
  const content = formData.get("content");

  if (typeof caseId !== "string" || !UUID_PATTERN.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (
    activityType !== "internal_note" &&
    activityType !== "manual_contact"
  ) {
    throw new Error("Invalid activity type.");
  }

  if (typeof content !== "string") {
    throw new Error("Activity content is required.");
  }

  const cleanContent = content.trim();

  if (cleanContent.length < 1 || cleanContent.length > 10000) {
    throw new Error("Activity must contain 1 to 10000 characters.");
  }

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
    throw new Error("You do not have permission to record activities.");
  }

  const { data: collectionCase, error: caseError } = await supabase
    .from("collection_cases")
    .select("id")
    .eq("id", caseId)
    .eq("organization_id", membership.organization_id)
    .maybeSingle();

  if (caseError || !collectionCase) {
    throw new Error("Collection case not found.");
  }

  const { error: activityError } = await supabase.rpc(
    "record_collection_activity",
    {
      target_organization_id: membership.organization_id,
      target_case_id: caseId,
      target_activity_type: activityType,
      activity_content: cleanContent,
    }
  );

  if (activityError) {
    throw new Error(activityError.message);
  }

  revalidatePath(`/dashboard/follow-ups/${caseId}`);
  revalidatePath("/dashboard/follow-ups");

  redirect(`/dashboard/follow-ups/${caseId}`);
}
