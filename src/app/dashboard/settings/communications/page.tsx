import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { saveCommunicationPreferences, pauseCollectionAutomation } from "./actions";

async function CommunicationSettingsContent({
  searchParams,
}: {
  searchParams: Promise<{ saved?: string; paused?: string }>;
}) {
  const params = await searchParams;
  await connection();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);
  if (membershipError || !memberships || memberships.length !== 1) {
    return <main className="mx-auto max-w-xl p-8">Company selection is required before editing communication preferences.</main>;
  }

  const canManage = ["owner", "admin"].includes(memberships[0].role);
  const { data: preferences, error } = await supabase
    .from("collection_preferences")
    .select("tone,frequency,custom_instruction")
    .eq("organization_id", memberships[0].organization_id)
    .maybeSingle();
  if (error) throw new Error("Unable to load communication preferences.");

  const { data: automation, error: automationError } = await supabase
    .from("collection_automation_settings")
    .select("enabled,updated_at")
    .eq("organization_id", memberships[0].organization_id)
    .maybeSingle();
  if (automationError) throw new Error("Unable to load automation status.");

  const { data: candidates, error: candidateError } = canManage
    ? await supabase.rpc("preview_collection_automation_candidates", {
        target_organization_id: memberships[0].organization_id,
      })
    : { data: null, error: null };
  if (candidateError) throw new Error("Unable to preview eligible follow-ups.");

  const { data: readinessRows, error: readinessError } = canManage
    ? await supabase.rpc("preview_collection_sync_readiness", {
        target_organization_id: memberships[0].organization_id,
      })
    : { data: null, error: null };
  if (readinessError) throw new Error("Unable to load synchronization readiness.");
  const readiness = readinessRows?.[0] ?? null;

  return (
    <main className="min-h-screen bg-slate-50 px-5 py-10 text-slate-900">
      <div className="mx-auto max-w-xl">
        <Link href="/dashboard" className="text-sm text-teal-700 hover:underline">Back to dashboard</Link>
        <h1 className="mt-7 text-3xl font-semibold">Communication preferences</h1>
        <p className="mt-2 text-sm text-slate-600">
          Choose how your company follows up. You can change these settings anytime.
        </p>
        {params.saved === "1" && <p role="status" className="mt-5 rounded-xl bg-teal-50 p-3 text-sm text-teal-900">Preferences saved.</p>}
        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">Automatic follow-ups</h2>
          <p className="mt-2 text-sm text-slate-600">
            {automation?.enabled ? "Automatic follow-ups authorized" : "Automatic follow-ups are off"}. Automatic sending is not yet available.
          </p>
          {params.paused === "1" && (
            <p role="status" className="mt-4 rounded-xl bg-teal-50 p-3 text-sm text-teal-900">
              Automatic follow-ups paused.
            </p>
          )}

          {canManage && (
            automation?.enabled ? (
              <form action={pauseCollectionAutomation} className="mt-4">
                <button type="submit" className="rounded-xl border border-slate-300 px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
                  Pause automatic follow-ups
                </button>
              </form>
            ) : (
              <div className="mt-4">
                <button type="button" disabled className="rounded-xl bg-slate-100 px-5 py-3 text-sm font-semibold text-slate-500">
                  Start automatic follow-ups
                </button>
                <p className="mt-2 text-xs text-slate-500">
                  Automatic follow-ups will be available soon.
                </p>
              </div>
            )
          )}

          {canManage && (
            <div className="mt-5 space-y-3 border-t border-slate-100 pt-4">
              <p className="text-sm font-semibold text-slate-800">Connection readiness</p>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span>QuickBooks balance check</span>
                <Link href="/dashboard/settings/accounting" className="font-medium text-teal-700 hover:underline">
                  {readiness?.accounting_fresh ? "Up to date" : "Needs sync"}
                </Link>
              </div>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span>Gmail reply check</span>
                <Link href="/dashboard/settings/email" className="font-medium text-teal-700 hover:underline">
                  {readiness?.replies_fresh ? "Up to date" : "Needs sync"}
                </Link>
              </div>
              <p className="text-xs text-slate-500">
                These checks are time-limited. QuickBooks must have synced within 60 minutes and Gmail within 15 minutes. Automatic sending remains unavailable.
              </p>
            </div>
          )}
          {canManage && (
            <div className="mt-5 border-t border-slate-100 pt-4">
              <p className="text-sm font-medium text-slate-800">
                Preliminary follow-up candidates: {candidates?.length ?? 0}{(candidates?.length ?? 0) === 100 ? "+" : ""}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Read-only preview of overdue invoices. Final eligibility also requires recent accounting and reply checks.
              </p>
              {(candidates?.length ?? 0) > 0 && (
                <div className="mt-3 max-h-56 space-y-2 overflow-y-auto">
                  {(candidates ?? []).slice(0, 10).map((item: { case_id: string; invoice_number: string; due_date: string }) => (
                    <Link key={item.case_id} href={`/dashboard/follow-ups/${item.case_id}`} className="block rounded-lg border border-slate-100 px-3 py-2 text-sm text-teal-700 hover:bg-slate-50">
                      Invoice {item.invoice_number} · Due {item.due_date}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
        <form action={saveCommunicationPreferences} className="mt-6 space-y-6 rounded-2xl border border-slate-200 bg-white p-6">
          <fieldset disabled={!canManage}>
            <legend className="text-sm font-semibold">Tone</legend>
            <div className="mt-3 space-y-3">
              {([
                ["friendly", "Friendly", "Warm and courteous"],
                ["professional", "Professional", "Clear and respectful"],
                ["firm", "Firm", "Direct but polite"],
              ] as const).map(([value, title, description]) => (
                <label key={value} className="flex cursor-pointer items-start gap-3">
                  <input type="radio" name="tone" value={value} defaultChecked={(preferences?.tone ?? "professional") === value} className="mt-1 accent-teal-700" />
                  <span><span className="block text-sm font-medium">{title}</span><span className="text-xs text-slate-500">{description}</span></span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset disabled={!canManage}>
            <legend className="text-sm font-semibold">Follow-up frequency</legend>
            <div className="mt-3 space-y-3">
              {([
                ["gentle", "Gentle", "Fewer reminders"],
                ["recommended", "Recommended", "Balanced follow-up timing"],
                ["persistent", "Persistent", "More frequent reminders"],
              ] as const).map(([value, title, description]) => (
                <label key={value} className="flex cursor-pointer items-start gap-3">
                  <input type="radio" name="frequency" value={value} defaultChecked={(preferences?.frequency ?? "recommended") === value} className="mt-1 accent-teal-700" />
                  <span><span className="block text-sm font-medium">{title}</span><span className="text-xs text-slate-500">{description}</span></span>
                </label>
              ))}
            </div>
          </fieldset>
          <div>
            <label htmlFor="custom_instruction" className="block text-sm font-semibold">Additional instructions (optional)</label>
            <p className="mt-1 text-xs text-slate-500">For example, preferred wording. Do not include passwords or payment details.</p>
            <textarea id="custom_instruction" name="custom_instruction" maxLength={500} rows={3} disabled={!canManage} defaultValue={preferences?.custom_instruction ?? ""} className="mt-3 w-full rounded-xl border border-slate-300 p-3 text-sm focus:border-teal-700 focus:outline-none" />
          </div>
          <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
            Saving these settings does not activate automatic sending. Messages still require approval.
          </p>
          <button disabled={!canManage} type="submit" className="rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50">Save preferences</button>
          {!canManage && <p className="text-xs text-slate-500">Only owners and admins can change these settings.</p>}
        </form>
      </div>
    </main>
  );
}

export default function CommunicationSettings({
  searchParams,
}: {
  searchParams: Promise<{ saved?: string; paused?: string }>;
}) {
  return (
    <Suspense fallback={
      <main className="min-h-screen bg-slate-50 px-5 py-10">
        <div className="mx-auto max-w-xl text-sm text-slate-500">Loading communication preferences...</div>
      </main>
    }>
      <CommunicationSettingsContent searchParams={searchParams} />
    </Suspense>
  );
}
