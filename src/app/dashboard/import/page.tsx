import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { InvoiceImport } from "@/components/import/invoice-import";
import { PdfInvoiceImport } from "@/components/import/pdf-invoice-import";

async function ImportPageContent() {
  await connection();

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) redirect("/login");

  const { data: membership, error } = await supabase
    .from("organization_members")
    .select("organization_id")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();

  if (error) throw new Error("Unable to load workspace.");
  if (!membership) redirect("/onboarding");

  return (
    <>
      <div className="bg-slate-50 px-6 pt-8">
        <div className="mx-auto max-w-6xl">
          <PdfInvoiceImport />
        </div>
      </div>
      <InvoiceImport />
    </>
  );
}

export default function ImportPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-slate-50 p-10 text-slate-500">
          Loading invoice import...
        </main>
      }
    >
      <ImportPageContent />
    </Suspense>
  );
}
