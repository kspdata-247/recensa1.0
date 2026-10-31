"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export async function startCollectionCase(formData: FormData) {
  const invoiceId = formData.get("invoice_id");

  if (
    typeof invoiceId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invoiceId)
  ) {
    throw new Error("Invalid invoice identifier.");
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
    throw new Error("You do not have permission to start collection cases.");
  }

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .select("id")
    .eq("id", invoiceId)
    .eq("organization_id", membership.organization_id)
    .single();

  if (invoiceError || !invoice) {
    throw new Error("Invoice not found.");
  }

  const { data: caseId, error: caseError } = await supabase.rpc(
    "create_collection_case",
    {
      target_organization_id: membership.organization_id,
      target_invoice_id: invoiceId,
    }
  );

  if (caseError || typeof caseId !== "string") {
    throw new Error(
      caseError?.message ?? "Unable to start the collection case."
    );
  }

  revalidatePath("/dashboard/follow-ups");

  redirect(`/dashboard/follow-ups/${caseId}`);
}
