import Link from "next/link";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import {
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  RefreshCw,
  ShieldCheck,
  BookOpen,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { SyncButton } from "./sync-button";

type AccountingConnection = {
  id: string;
  company_name: string | null;
  external_company_id: string;
  status: "pending" | "connected" | "needs_attention" | "disconnected";
  connected_at: string | null;
  last_sync_completed_at: string | null;
};

async function AccountingContent() {
  await connection();

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/login");

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);

  if (membershipError || !memberships?.length) {
    throw new Error("Unable to load company membership.");
  }

  if (memberships.length !== 1) {
    return (
      <main className="min-h-screen bg-slate-50 px-5 py-10">
        <div className="mx-auto max-w-3xl rounded-xl border bg-white p-6">
          <h1 className="text-xl font-semibold">Company selection required</h1>
          <p className="mt-2 text-slate-600">
            Your account belongs to multiple companies. Accounting connections
            are paused until company selection is available.
          </p>
        </div>
      </main>
    );
  }

  const organizationId = memberships[0].organization_id as string;
  const canManage = ["owner", "admin"].includes(memberships[0].role);

  const { data, error } = await supabase
    .from("accounting_connections")
    .select(
      "id,company_name,external_company_id,status,connected_at,last_sync_completed_at"
    )
    .eq("organization_id", organizationId)
    .eq("provider", "quickbooks")
    .order("created_at", { ascending: false });

  if (error) throw new Error("Unable to load accounting connections.");

  const connections = (data ?? []) as AccountingConnection[];
  const activeConnection = connections.find((item) =>
    ["pending", "connected", "needs_attention"].includes(item.status)
  );

  const quickbooksReady = Boolean(
    process.env.QUICKBOOKS_CLIENT_ID &&
    process.env.QUICKBOOKS_CLIENT_SECRET &&
    process.env.QUICKBOOKS_REDIRECT_URI &&
    process.env.MAIL_TOKEN_ENCRYPTION_KEY
  );

  return (
    <main className="min-h-screen bg-slate-50 px-5 py-10 text-slate-900">
      <div className="mx-auto max-w-3xl">
        <Link
          href="/dashboard"
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-teal-700"
        >
          <ArrowLeft size={16} />
          Back to dashboard
        </Link>

        <div className="mt-8">
          <h1 className="text-3xl font-semibold tracking-tight">
            Accounting
          </h1>
          <p className="mt-3 text-slate-600">
            Connect your accounting software to keep customer balances and
            outstanding invoices up to date.
          </p>
        </div>

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">QuickBooks Online</h2>
          <p className="mt-2 text-sm text-slate-500">
            Connect your existing QuickBooks company. No file exports or
            technical setup required.
          </p>

          <div className="mt-6 rounded-xl border border-slate-200 p-5">
            <BookOpen size={26} className="text-teal-700" />

            <h3 className="mt-4 font-semibold">
              {activeConnection?.company_name ?? "Connect QuickBooks"}
            </h3>

            <p className="mt-2 text-sm text-slate-500">
              {activeConnection
                ? `Company ID: ${activeConnection.external_company_id}`
                : "Authorize Recensa to read your customer and invoice information."}
            </p>

            {canManage && quickbooksReady ? (
              <a
                href="/api/accounting/quickbooks/connect"
                className="mt-5 inline-flex rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
              >
                {activeConnection ? "Reconnect QuickBooks" : "Connect QuickBooks"}
              </a>
            ) : (
              <button
                type="button"
                disabled
                className="mt-5 cursor-not-allowed rounded-xl bg-slate-100 px-5 py-2.5 text-sm font-semibold text-slate-500"
              >
                {!canManage ? "Admin access required" : "Setup required"}
              </button>
            )}
          </div>
        </section>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">Connection status</h2>

          {!activeConnection ? (
            <p className="mt-4 text-sm text-slate-500">
              No QuickBooks company is currently connected.
            </p>
          ) : (
            <div className="mt-5 space-y-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                {activeConnection.status === "connected" ? (
                  <CheckCircle2 size={18} className="text-teal-700" />
                ) : (
                  <CircleAlert size={18} className="text-amber-600" />
                )}
                <span className="capitalize">
                  {activeConnection.status.replaceAll("_", " ")}
                </span>
              </div>

              <div className="flex items-center gap-2 text-sm text-slate-500">
                <RefreshCw size={16} />
                {activeConnection.last_sync_completed_at
                  ? `Last sync: ${new Date(
                      activeConnection.last_sync_completed_at
                    ).toLocaleString("en-US", { timeZone: "UTC" })} UTC`
                  : "No synchronization completed yet"}
              </div>

              {canManage && activeConnection.status === "connected" && (
                <SyncButton />
              )}
            </div>
          )}
        </section>

        <div className="mt-6 flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-5">
          <ShieldCheck size={21} className="shrink-0 text-teal-700" />
          <div>
            <p className="text-sm font-semibold">Your data stays under your control</p>
            <p className="mt-1 text-sm text-slate-500">
              Recensa reads customer and invoice information from QuickBooks.
              Synchronization runs when you select Sync now. It does not
              send payment reminders or contact customers.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}

export default function AccountingPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-slate-50 px-5 py-10">
          <div className="mx-auto max-w-3xl">
            <p className="text-sm text-slate-500">
              Loading accounting settings...
            </p>
          </div>
        </main>
      }
    >
      <AccountingContent />
    </Suspense>
  );
}
