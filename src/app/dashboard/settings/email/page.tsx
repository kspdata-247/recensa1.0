import Link from "next/link";
import { DisconnectButton } from "./disconnect-button";
import { disconnectMailbox } from "./actions";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import {
  ArrowLeft,
  CheckCircle2,
  CircleAlert,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";

type EmailConnection = {
  id: string;
  provider: "google" | "microsoft";
  email_address: string;
  display_name: string | null;
  status: "pending" | "connected" | "needs_attention" | "disconnected";
  connected_at: string | null;
  gmail_read_enabled: boolean;
};

async function CompanyEmailContent() {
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

  // Until Recensa has an explicit organization switcher, refuse ambiguous selections.
  if (memberships.length !== 1) {
    return <main className="min-h-screen bg-slate-50 px-5 py-10"><div className="mx-auto max-w-3xl rounded-xl border bg-white p-6"><h1 className="text-xl font-semibold">Company selection required</h1><p className="mt-2 text-slate-600">Your account belongs to multiple companies. Mailbox connections are paused until company selection is available.</p></div></main>;
  }
  const organizationId = memberships[0].organization_id as string;
  const canManage = ["owner", "admin"].includes(memberships[0].role);

  const { data, error } = await supabase
    .from("company_email_connections")
    .select("id,provider,email_address,display_name,status,connected_at,gmail_read_enabled")
    .eq("organization_id", organizationId)
    .order("created_at", { ascending: false });

  if (error) throw new Error("Unable to load company email connections.");

  const connections = (data ?? []) as EmailConnection[];
  const connectedGoogle = connections.find(
    (connection) =>
      connection.provider === "google" &&
      connection.status === "connected"
  );
  const googleReady = Boolean(process.env.GOOGLE_MAIL_CLIENT_ID && process.env.GOOGLE_MAIL_CLIENT_SECRET && process.env.GOOGLE_MAIL_REDIRECT_URI && process.env.MAIL_TOKEN_ENCRYPTION_KEY);

  const providerName = (provider: EmailConnection["provider"]) =>
    provider === "google" ? "Google Workspace" : "Microsoft 365";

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
            Company Email
          </h1>
          <p className="mt-3 text-slate-600">
            Connect your company mailbox to manage payment reminders and
            customer conversations in one place.
          </p>
        </div>

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">Connect a mailbox</h2>
          <p className="mt-2 text-sm text-slate-500">
            Choose the email service your company already uses.
            No SMTP configuration or DNS changes required.
          </p>

          <div className="mt-6 grid gap-4 sm:grid-cols-2">
            {(["google", "microsoft"] as const).map((provider) => (
              <div
                key={provider}
                className="rounded-xl border border-slate-200 p-5"
              >
                <Mail size={25} className="text-teal-700" />
                <h3 className="mt-4 font-semibold">
                  {providerName(provider)}
                </h3>
                <p className="mt-2 text-sm text-slate-500">
                  Connect your existing company email account.
                </p>
                {provider === "google" && connectedGoogle && canManage ? (
                  <div className="mt-5 space-y-3">
                    <a
                      href={`/api/company-email/google/connect?connection_id=${encodeURIComponent(connectedGoogle.id)}`}
                      className="block w-full rounded-xl border border-teal-700 px-4 py-2.5 text-center text-sm font-semibold text-teal-700 hover:bg-teal-50"
                    >
                      {connectedGoogle.gmail_read_enabled
                        ? "Renew Google access"
                        : "Enable reply access"}
                    </a>
                    <DisconnectButton
                      action={disconnectMailbox}
                      connectionId={connectedGoogle.id}
                    />
                  </div>
                ) : provider === "google" && googleReady && canManage ? (
                  <a href="/api/company-email/google/connect" className="mt-5 block w-full rounded-xl bg-teal-700 px-4 py-2.5 text-center text-sm font-semibold text-white hover:bg-teal-800">Connect with Google</a>
                ) : (
                  <button type="button" disabled className="mt-5 w-full cursor-not-allowed rounded-xl bg-slate-100 px-4 py-2.5 text-sm font-semibold text-slate-500">{provider === "google" ? "Setup required" : "Coming soon"}</button>
                )}
              </div>
            ))}
          </div>
        </section>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold">Your mailboxes</h2>

          {connections.length === 0 ? (
            <div className="mt-5 rounded-xl bg-slate-50 p-5">
              <Mail size={23} className="text-slate-400" />
              <p className="mt-3 font-medium">No mailboxes connected</p>
              <p className="mt-1 text-sm text-slate-500">
                Once connected, your company email will appear here.
              </p>
            </div>
          ) : (
            <div className="mt-5 space-y-3">
              {connections.map((connection) => (
                <div
                  key={connection.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-4"
                >
                  <div>
                    <p className="font-medium">
                      {connection.email_address}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {providerName(connection.provider)}
                    </p>
                    {connection.provider === "google" && connection.status === "connected" && (
                      <p className="mt-1 text-xs text-slate-500">
                        Sending enabled · {connection.gmail_read_enabled
                          ? "Reply access enabled"
                          : "Reply access not enabled"}
                      </p>
                    )}
                  </div>

                  <span className="inline-flex items-center gap-2 text-sm font-medium text-slate-600">
                    {connection.status === "connected" ? (
                      <CheckCircle2 size={16} className="text-teal-700" />
                    ) : (
                      <CircleAlert size={16} />
                    )}
                    {connection.status.replaceAll("_", " ")}
                  </span>
                  {connection.status === "connected" && canManage && connection.provider !== "google" && (
                    <DisconnectButton action={disconnectMailbox} connectionId={connection.id} />
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="mt-6 flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-5">
          <ShieldCheck size={21} className="shrink-0 text-teal-700" />
          <div>
            <p className="text-sm font-semibold">
              You stay in control
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Connecting a mailbox will not automatically send reminders.
              Messages must be reviewed and explicitly authorized.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}


export default function CompanyEmailPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-slate-50 px-5 py-10">
          <div className="mx-auto max-w-3xl">
            <p className="text-sm text-slate-500">
              Loading company email settings...
            </p>
          </div>
        </main>
      }
    >
      <CompanyEmailContent />
    </Suspense>
  );
}
