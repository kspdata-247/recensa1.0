import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { LogoutButton } from "@/components/logout-button";

async function DashboardPageContent() {
  await connection();
  const supabase = await createClient();

  const { data: { user }, error: authError } =
    await supabase.auth.getUser();

  if (authError || !user) {
    redirect("/login");
  }

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id, role, organizations(id, name)")
    .eq("user_id", user.id)
    .limit(1);

  if (membershipError) {
    throw new Error("Unable to load your company.");
  }

  if (!memberships || memberships.length === 0) {
    redirect("/onboarding");
  }

  const membership = memberships[0];
  const organization = Array.isArray(membership.organizations)
    ? membership.organizations[0]
    : membership.organizations;

  if (!organization) {
    throw new Error("Company information is unavailable.");
  }

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <div className="text-2xl font-bold tracking-tight text-slate-900">
            recensa<span className="text-teal-600">.</span>
          </div>
          <LogoutButton />
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-12">
        <p className="text-sm font-medium text-teal-700">
          Company workspace
        </p>

        <h1 className="mt-2 text-3xl font-semibold text-slate-900">
          {organization.name}
        </h1>

        <p className="mt-3 text-slate-500">
          Your dedicated accounts receivable desk.
        </p>

        <div className="mt-10 grid gap-5 md:grid-cols-3">
          {[
            ["Outstanding invoices", "0"],
            ["Active follow-ups", "0"],
            ["Payment commitments", "0"],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-xl border border-slate-200 bg-white p-6"
            >
              <p className="text-sm text-slate-500">{label}</p>
              <p className="mt-4 text-3xl font-semibold text-slate-900">
                {value}
              </p>
            </div>
          ))}
        </div>

        <div className="mt-8 rounded-xl border border-slate-200 bg-white p-8">
          <h2 className="text-xl font-semibold text-slate-900">
            Get started with Recensa
          </h2>
          <p className="mt-3 max-w-xl text-slate-600">
            Your workspace is ready. Soon you&apos;ll be able to connect
            your accounting software or import invoices, review overdue
            balances, and approve your first follow-ups.
          </p>
        </div>
      </div>
    </main>
  );
}


export default function DashboardPage() {
  return (
    <Suspense fallback={
      <main className="flex min-h-screen items-center justify-center bg-slate-50">
        <p className="text-sm text-slate-500">Loading your workspace...</p>
      </main>
    }>
      <DashboardPageContent />
    </Suspense>
  );
}
