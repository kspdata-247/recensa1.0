import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, Mail, Phone } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { loadAllRows } from "@/lib/supabase/load-all-rows";
import { startCollectionCase } from "@/app/dashboard/follow-ups/actions";
import { updateCustomerContact } from "./contact-actions";

type PageProps = {
  params: Promise<{ id: string }>;
};

type Invoice = {
  id: string;
  invoice_number: string;
  currency: string;
  total_amount: number | string;
  outstanding_amount: number | string;
  issue_date: string | null;
  due_date: string;
  status: string;
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cents(value: number | string): bigint {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);

  if (!match) throw new Error("Invalid invoice amount.");

  return (
    BigInt(match[1]) * BigInt(100) +
    BigInt((match[2] ?? "").padEnd(2, "0"))
  );
}

function money(value: bigint, currency: string): string {
  const whole = value / BigInt(100);
  const fraction = (value % BigInt(100)).toString().padStart(2, "0");

  return `${currency} ${whole.toLocaleString("en-US")}.${fraction}`;
}

async function CustomerContent({ id }: { id: string }) {
  await connection();

  if (!uuidPattern.test(id)) notFound();

  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) redirect("/login");

  const { data: membership, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();

  if (membershipError) throw new Error("Unable to load workspace.");
  if (!membership) redirect("/onboarding");

  const organizationId = membership.organization_id;
  const canManage = ["owner", "admin"].includes(membership.role);

  const { data: customer, error: customerError } = await supabase
    .from("customers")
    .select("id,name,contact_name,email,phone,created_at")
    .eq("id", id)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (customerError) throw new Error("Unable to load customer.");
  if (!customer) notFound();

  const [invoices, cases] = await Promise.all([
    loadAllRows<Invoice>(async (from, to) =>
      await supabase
        .from("invoices")
        .select(
          "id,invoice_number,currency,total_amount,outstanding_amount,issue_date,due_date,status"
        )
        .eq("organization_id", organizationId)
        .eq("customer_id", customer.id)
        .order("due_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    loadAllRows<{ id: string; invoice_id: string }>(async (from, to) =>
      await supabase
        .from("collection_cases")
        .select("id,invoice_id")
        .eq("organization_id", organizationId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const caseByInvoice = new Map(
    cases.map((item) => [item.invoice_id, item.id])
  );

  const today = new Date().toISOString().slice(0, 10);

  const balances = new Map<
    string,
    { outstanding: bigint; overdue: bigint }
  >();

  let overdueCount = 0;

  for (const invoice of invoices) {
    if (invoice.status === "void") continue;

    const amount = cents(invoice.outstanding_amount);
    if (amount === BigInt(0)) continue;

    const current = balances.get(invoice.currency) ?? {
      outstanding: BigInt(0),
      overdue: BigInt(0),
    };

    current.outstanding += amount;

    if (invoice.due_date < today) {
      current.overdue += amount;
      overdueCount++;
    }

    balances.set(invoice.currency, current);
  }

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <Link
            href="/dashboard"
            className="text-2xl font-bold tracking-tight text-slate-900"
          >
            recensa<span className="text-teal-600">.</span>
          </Link>

          <Link
            href="/dashboard/customers"
            className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-teal-700"
          >
            <ArrowLeft size={16} />
            All customers
          </Link>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-10">
        <p className="text-sm font-medium text-teal-700">
          Customer account
        </p>

        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-900">
          {customer.name}
        </h1>

        {customer.contact_name && (
          <p className="mt-3 text-sm text-slate-600">
            Primary contact: <span className="font-medium text-slate-900">{customer.contact_name}</span>
          </p>
        )}

        <div className="mt-5 flex flex-wrap gap-5 text-sm text-slate-600">
          {customer.email && (
            <span className="inline-flex items-center gap-2">
              <Mail size={16} />
              {customer.email}
            </span>
          )}

          {customer.phone && (
            <span className="inline-flex items-center gap-2">
              <Phone size={16} />
              {customer.phone}
            </span>
          )}
        </div>


        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="font-semibold text-slate-900">
            Primary contact
          </h2>
          <p className="mt-2 text-sm text-slate-500">
            Add the person responsible for invoices at this company.
            Payment reminders can address them personally.
          </p>

          {canManage ? (
            <form action={updateCustomerContact} className="mt-5 flex flex-wrap items-end gap-3">
              <input type="hidden" name="customer_id" value={customer.id} />
              <label className="flex min-w-64 flex-1 flex-col gap-2 text-sm font-medium text-slate-700">
                Contact name (optional)
                <input
                  name="contact_name"
                  type="text"
                  maxLength={200}
                  defaultValue={customer.contact_name ?? ""}
                  placeholder="e.g. Sarah Johnson"
                  className="rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-900"
                />
              </label>
              <label className="flex min-w-64 flex-1 flex-col gap-2 text-sm font-medium text-slate-700">
                Email
                <input
                  name="email"
                  type="email"
                  maxLength={254}
                  defaultValue={customer.email ?? ""}
                  placeholder="billing@company.com"
                  className="rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-900"
                />
              </label>
              <label className="flex min-w-64 flex-1 flex-col gap-2 text-sm font-medium text-slate-700">
                Phone (optional)
                <input
                  name="phone"
                  type="tel"
                  maxLength={50}
                  defaultValue={customer.phone ?? ""}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-900"
                />
              </label>
              <button
                type="submit"
                className="rounded-lg bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800"
              >
                {customer.contact_name?.trim()
                  ? "Edit contact"
                  : "Save contact"}
              </button>
            </form>
          ) : (
            <p className="mt-4 text-sm text-slate-700">
              {customer.contact_name ?? "No primary contact saved."}
            </p>
          )}
        </section>

        <div className="mt-8 grid gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-sm text-slate-500">Total invoices</p>
            <p className="mt-2 text-2xl font-semibold">{invoices.length}</p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-sm text-slate-500">Overdue invoices</p>
            <p className="mt-2 text-2xl font-semibold text-rose-700">
              {overdueCount}
            </p>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-sm text-slate-500">Outstanding balances</p>

            {balances.size ? (
              [...balances.entries()].map(([currency, value]) => (
                <div key={currency} className="mt-2">
                  <p className="font-semibold text-slate-900">
                    {money(value.outstanding, currency)}
                  </p>
                  {value.overdue > BigInt(0) && (
                    <p className="text-xs text-rose-700">
                      {money(value.overdue, currency)} overdue
                    </p>
                  )}
                </div>
              ))
            ) : (
              <p className="mt-2 text-sm text-slate-500">No balance</p>
            )}
          </div>
        </div>

        <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-6 py-5">
            <h2 className="font-semibold text-slate-900">
              Invoice history
            </h2>
            <Link
              href={`/dashboard/follow-ups?customer=${customer.id}`}
              className="text-sm font-semibold text-teal-700 hover:text-teal-900"
            >
              View collections
            </Link>
          </div>

          {invoices.length === 0 ? (
            <p className="px-6 py-10 text-sm text-slate-500">
              No invoices for this customer.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-6 py-4">Invoice</th>
                    <th className="px-6 py-4">Due date</th>
                    <th className="px-6 py-4">Total</th>
                    <th className="px-6 py-4">Outstanding</th>
                    <th className="px-6 py-4">Status</th>
                    <th className="px-6 py-4 text-right">Collection action</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-100">
                  {invoices.map((invoice) => {
                    const amount = cents(invoice.outstanding_amount);
                    const overdue =
                      invoice.status !== "void" &&
                      amount > BigInt(0) &&
                      invoice.due_date < today;

                    const caseId = caseByInvoice.get(invoice.id);

                    const label =
                      invoice.status === "void"
                        ? "Void"
                        : amount === BigInt(0)
                          ? "Paid"
                          : overdue
                            ? "Overdue"
                            : "Open";

                    return (
                      <tr key={invoice.id}>
                        <td className="px-6 py-4 font-medium text-slate-900">
                          {invoice.invoice_number}
                        </td>
                        <td className="px-6 py-4 text-slate-600">
                          {invoice.due_date}
                        </td>
                        <td className="px-6 py-4 text-slate-700">
                          {money(cents(invoice.total_amount), invoice.currency)}
                        </td>
                        <td className="px-6 py-4 text-slate-700">
                          {money(amount, invoice.currency)}
                        </td>
                        <td
                          className={`px-6 py-4 font-medium ${
                            overdue ? "text-rose-700" : "text-slate-600"
                          }`}
                        >
                          {label}
                        </td>
                        <td className="px-6 py-4 text-right">
                          {caseId ? (
                            <Link
                              href={`/dashboard/follow-ups/${caseId}`}
                              className="font-semibold text-teal-700 hover:text-teal-900"
                            >
                              View case
                            </Link>
                          ) : overdue && canManage ? (
                            <form action={startCollectionCase}>
                              <input
                                type="hidden"
                                name="invoice_id"
                                value={invoice.id}
                              />
                              <button
                                type="submit"
                                className="font-semibold text-teal-700 hover:text-teal-900"
                              >
                                Start collection
                              </button>
                            </form>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <p className="mt-5 text-xs text-slate-400">
          Showing {invoices.length} invoices for this customer.
        </p>
      </div>
    </main>
  );
}

async function CustomerRouteContent({ params }: PageProps) {
  const { id } = await params;
  return <CustomerContent id={id} />;
}

export default function CustomerPage({ params }: PageProps) {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-slate-50 p-10 text-slate-500">
          Loading customer account...
        </main>
      }
    >
      <CustomerRouteContent params={params} />
    </Suspense>
  );
}
