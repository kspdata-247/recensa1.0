import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { CompanyForm } from "@/components/onboarding/company-form";

async function OnboardingPageContent() {
  await connection();
  const supabase = await createClient();

  const { data: { user }, error: authError } =
    await supabase.auth.getUser();

  if (authError || !user) {
    redirect("/login");
  }

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id")
    .eq("user_id", user.id)
    .limit(1);

  if (membershipError) {
    throw new Error("Unable to load your workspace.");
  }

  if (memberships && memberships.length > 0) {
    redirect("/dashboard");
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-lg">
        <div className="mb-10 text-center">
          <div className="text-3xl font-bold tracking-tight text-slate-900">
            recensa<span className="text-teal-600">.</span>
          </div>
          <p className="mt-3 text-sm text-slate-500">
            Your dedicated accounts receivable desk
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          <h1 className="text-2xl font-semibold text-slate-900">
            Set up your company
          </h1>

          <p className="mt-2 text-sm text-slate-500">
            Create your workspace to start organizing overdue invoices
            and managing customer follow-ups.
          </p>

          <CompanyForm />
        </div>
      </div>
    </main>
  );
}


export default function OnboardingPage() {
  return (
    <Suspense fallback={
      <main className="flex min-h-screen items-center justify-center bg-slate-50">
        <p className="text-sm text-slate-500">Loading your workspace...</p>
      </main>
    }>
      <OnboardingPageContent />
    </Suspense>
  );
}
