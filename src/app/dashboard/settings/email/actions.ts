"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
export async function disconnectMailbox(data: FormData): Promise<void> {
  const id = data.get("connection_id");
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)) throw new Error("Invalid mailbox");
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const { error } = await supabase.rpc("disconnect_company_mailbox", { target_connection_id: id });
  if (error) throw new Error("Unable to disconnect mailbox");
  revalidatePath("/dashboard/settings/email");
  redirect("/dashboard/settings/email?disconnected=1");
}
