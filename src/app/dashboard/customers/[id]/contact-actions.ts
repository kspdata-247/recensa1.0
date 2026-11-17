"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function updateCustomerContact(formData: FormData) {
  const customerId = formData.get("customer_id");
  const rawName = formData.get("contact_name");
  const rawEmail = formData.get("email");
  const rawPhone = formData.get("phone");

  if (typeof customerId !== "string" || !UUID_PATTERN.test(customerId)) {
    throw new Error("Invalid customer.");
  }

  if (typeof rawName !== "string") {
    throw new Error("Invalid contact name.");
  }

  if (typeof rawEmail !== "string" || typeof rawPhone !== "string") {
    throw new Error("Invalid contact details.");
  }

  const contactName = rawName.trim();
  const email = rawEmail.trim().toLowerCase();
  const phone = rawPhone.trim();

  if (email.length > 254 ||
      (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error("Enter a valid email address.");
  }

  if (phone.length > 50) {
    throw new Error("Phone number must be 50 characters or fewer.");
  }

  if (contactName.length > 200) {
    throw new Error("Contact name must be 200 characters or fewer.");
  }

  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    redirect("/login");
  }

  const { data: membership, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();

  if (membershipError || !membership) {
    throw new Error("Unable to verify workspace membership.");
  }

  if (!["owner", "admin"].includes(membership.role)) {
    throw new Error("You do not have permission to edit customer contacts.");
  }

  const { data: updated, error: updateError } = await supabase
    .from("customers")
    .update({ contact_name: contactName || null, email: email || null, phone: phone || null })
    .eq("id", customerId)
    .eq("organization_id", membership.organization_id)
    .select("id")
    .maybeSingle();

  if (updateError || !updated) {
    throw new Error("Unable to save customer contact.");
  }

  revalidatePath(`/dashboard/customers/${customerId}`);
  revalidatePath("/dashboard/customers");
  revalidatePath("/dashboard/follow-ups");
  redirect(`/dashboard/customers/${customerId}`);
}
