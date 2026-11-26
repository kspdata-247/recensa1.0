"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export async function saveCommunicationPreferences(formData: FormData) {
  const tone = formData.get("tone");
  const frequency = formData.get("frequency");
  const instruction = formData.get("custom_instruction");

  if (
    typeof tone !== "string" ||
    !["friendly", "professional", "firm"].includes(tone) ||
    typeof frequency !== "string" ||
    !["gentle", "recommended", "persistent"].includes(frequency) ||
    typeof instruction !== "string" ||
    instruction.length > 500
  ) {
    throw new Error("Invalid communication preferences.");
  }

  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) redirect("/login");

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);

  if (membershipError || !memberships || memberships.length !== 1) {
    throw new Error("Select a single company before editing preferences.");
  }
  if (!["owner", "admin"].includes(memberships[0].role)) {
    throw new Error("Only company owners and admins can edit preferences.");
  }

  const { error } = await supabase.rpc("save_collection_preferences", {
    target_organization_id: memberships[0].organization_id,
    selected_tone: tone,
    selected_frequency: frequency,
    selected_instruction: instruction.trim(),
  });
  if (error) throw new Error("Unable to save communication preferences.");

  revalidatePath("/dashboard/settings/communications");
  redirect("/dashboard/settings/communications?saved=1");
}

export async function pauseCollectionAutomation() {
  const supabase = await createClient();

  const { data: { user }, error: authError } =
    await supabase.auth.getUser();

  if (authError || !user) redirect("/login");

  const { data: memberships, error: membershipError } =
    await supabase
      .from("organization_members")
      .select("organization_id,role")
      .eq("user_id", user.id)
      .limit(2);

  if (membershipError || !memberships || memberships.length !== 1) {
    throw new Error("Company selection is required.");
  }

  if (!["owner", "admin"].includes(memberships[0].role)) {
    throw new Error("Only company owners and admins can pause automatic follow-ups.");
  }

  const { error } = await supabase.rpc(
    "set_collection_automation_state",
    {
      target_organization_id: memberships[0].organization_id,
      target_enabled: false,
    }
  );

  if (error) {
    throw new Error("Unable to pause automatic follow-ups.");
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/settings/communications");
  redirect("/dashboard/settings/communications?paused=1");
}
