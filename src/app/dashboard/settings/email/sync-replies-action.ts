"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { runGoogleReplySync } from "@/lib/company-email/run-google-reply-sync";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function syncGoogleReplies(formData: FormData) {
  const connectionId = formData.get("connection_id");

  if (
    typeof connectionId !== "string" ||
    !UUID_PATTERN.test(connectionId)
  ) {
    throw new Error("Invalid mailbox connection.");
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
    .eq("user_id", user.id);

  if (membershipError || memberships?.length !== 1) {
    throw new Error("Company selection required.");
  }

  const membership = memberships[0];

  if (!["owner", "admin"].includes(membership.role)) {
    throw new Error("Only company owners and admins can synchronize replies.");
  }

  const { data: mailbox, error: mailboxError } = await supabase
    .from("company_email_connections")
    .select("id")
    .eq("id", connectionId)
    .eq("organization_id", membership.organization_id)
    .eq("provider", "google")
    .eq("status", "connected")
    .eq("gmail_read_enabled", true)
    .single();

  if (mailboxError || !mailbox) {
    throw new Error("Connected Gmail mailbox with reply access required.");
  }

  let status: string;

  try {
    const result = await runGoogleReplySync(mailbox.id);
    status = result.status;
  } catch {
    status = "error";
  }

  revalidatePath("/dashboard/settings/email");
  revalidatePath("/dashboard/replies");
  revalidatePath("/dashboard/follow-ups");

  redirect(
    `/dashboard/settings/email?reply_sync=${encodeURIComponent(status)}`
  );
}
