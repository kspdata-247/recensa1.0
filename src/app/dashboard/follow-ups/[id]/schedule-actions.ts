"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function scheduleCaseFollowUp(formData: FormData) {
  const caseId = formData.get("case_id");
  const scheduledAt = formData.get("scheduled_at");

  if (typeof caseId !== "string" || !UUID_PATTERN.test(caseId)) {
    throw new Error("Invalid collection case.");
  }

  if (
    typeof scheduledAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(scheduledAt)
  ) {
    throw new Error("Invalid follow-up date and time.");
  }

  const timestamp = new Date(scheduledAt);

  if (
    !Number.isFinite(timestamp.getTime()) ||
    timestamp.getTime() <= Date.now()
  ) {
    throw new Error("Choose a future follow-up date and time.");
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
    throw new Error("You do not have permission to schedule follow-ups.");
  }

  const { error } = await supabase.rpc("schedule_collection_follow_up", {
    target_organization_id: membership.organization_id,
    target_case_id: caseId,
    target_follow_up_at: scheduledAt,
  });

  if (error) {
    throw new Error(error.message);
  }

  revalidatePath("/dashboard/follow-ups");
  revalidatePath(`/dashboard/follow-ups/${caseId}`);

  redirect(`/dashboard/follow-ups/${caseId}`);
}
