import Link from "next/link";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarClock,
  FileText,
  Users,
  Wallet,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { LogoutButton } from "@/components/logout-button";

type Customer = {
  name: string;
  email: string | null;
};

type Invoice = {
  id: string;
  invoice_number: string;
  currency: string;
  total_amount: number;
  outstanding_amount: number;
  due_date: string;
  status: string;
  customer_id: string;
  customers: Customer | Customer[] | null;
};

function money(amount: number, currency: string) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(amount);
}

function dateLabel(date: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));
}

function daysOverdue(dueDate: string, today: string) {
  const due = Date.parse(`${dueDate}T00:00:00Z`);
  const current = Date.parse(`${today}T00:00:00Z`);

  return Math.max(0, Math.round((current - due) / 86400000));
}

function SummaryCard({
  label,
  value,
  detail,
  icon: Icon,
}: {
  label: string;
  value: string;
  detail: string;
  icon: typeof Wallet;
}) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-6">
      <div className="flex items-start justify-between">
        <p className="text-sm font-medium text-slate-500">{label}</p>
        <div className="rounded-lg bg-slate-50 p-2 text-slate-500">
          <Icon size={19} strokeWidth={1.8} />
        </div>
      </div>

      <p className="mt-5 text-3xl font-semibold tracking-tight text-slate-900">
        {value}
      </p>

      <p className="mt-2 text-sm text-slate-500">{detail}</p>
    </div>
  );
}

async function DashboardPageContent() {
  await connection();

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

  const { data, error: invoicesError } = await supabase
    .from("invoices")
    .select(`
      id,
      invoice_number,
      currency,
      total_amount,
      outstanding_amount,
      due_date,
      status,
      customer_id,
      customers(name, email)
    `)
    .eq("organization_id", membership.organization_id)
    .neq("status", "void")
    .gt("outstanding_amount", 0)
    .order("due_date", { ascending: true })
    .limit(1000);

  if (invoicesError) {
    throw new Error("Unable to load receivables.");
  }

  const invoices = (data ?? []) as Invoice[];

  // Compare calendar dates, not timestamps, to avoid timezone errors.
  const today = new Date().toISOString().slice(0, 10);

  const overdue = invoices.filter(
    (invoice) => invoice.due_date < today
  );

  const customersWithBalances = new Set(
    invoices.map((invoice) => invoice.customer_id)
  ).size;

  const balances = new Map<
    string,
    { outstanding: number; overdue: number }
  >();

  for (const invoice of invoices) {
    const currency = invoice.currency;
    const existing = balances.get(currency) ?? {
      outstanding: 0,
      overdue: 0,
    };

    existing.outstanding += Number(invoice.outstanding_amount);

    if (invoice.due_date < today) {
      existing.overdue += Number(invoice.outstanding_amount);
    }

    balances.set(currency, existing);
  }

  const currencies = [...balances.entries()].sort(
    ([a], [b]) => a.localeCompare(b)
  );

  const sortedInvoices = [...invoices].sort((a, b) => {
    const aOverdue = a.due_date < today;
    const bOverdue = b.due_date < today;

    if (aOverdue !== bOverdue) {
      return aOverdue ? -1 : 1;
    }

    return a.due_date.localeCompare(b.due_date);
  });

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <div className="text-2xl font-bold tracking-tight text-slate-900">
            recensa<span className="text-teal-600">.</span>
          </div>

          <div className="flex items-center gap-4">
            <Link
              href="/dashboard/follow-ups"
              className="text-sm font-medium text-slate-600 hover:text-teal-700"
            >
              Follow-up Desk
            </Link>
            <Link
              href="/dashboard/customers"
              className="text-sm font-medium text-slate-600 hover:text-teal-700"
            >
              Customers
            </Link>
            <Link
              href="/dashboard/import"
              className="inline-flex items-center rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-800"
            >
              Import invoices
            </Link>
            <LogoutButton />
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-10">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-teal-700">
              Receivables overview
            </p>

            <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-900">
              {organization.name}
            </h1>

            <p className="mt-2 text-slate-500">
              Your dedicated accounts receivable desk.
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm text-slate-500">
            As of {dateLabel(today)}
          </div>
        </div>

        <div className="mt-9 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <SummaryCard
            label="Outstanding invoices"
            value={String(invoices.length)}
            detail="Invoices with an unpaid balance"
            icon={FileText}
          />

          <SummaryCard
            label="Overdue invoices"
            value={String(overdue.length)}
            detail="Past their payment due date"
            icon={CalendarClock}
          />

          <SummaryCard
            label="Customers with balances"
            value={String(customersWithBalances)}
            detail="Customers with outstanding invoices"
            icon={Users}
          />

          <SummaryCard
            label="Overdue share"
            value={
              invoices.length
                ? `${Math.round((overdue.length / invoices.length) * 100)}%`
                : "0%"
            }
            detail="Share of open invoices overdue"
            icon={Wallet}
          />
        </div>

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <div className="mb-6">
            <h2 className="text-lg font-semibold text-slate-900">
              Receivables by currency
            </h2>

            <p className="mt-1 text-sm text-slate-500">
              Outstanding and overdue balances, separated by currency.
            </p>
          </div>

          {currencies.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-6 py-10 text-center">
              <Wallet className="mx-auto text-slate-400" size={28} />

              <p className="mt-4 font-medium text-slate-800">
                No outstanding receivables yet
              </p>

              <p className="mt-2 text-sm text-slate-500">
                Your balances will appear here after you import invoices.
              </p>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {currencies.map(([currency, totals]) => (
                <div
                  key={currency}
                  className="rounded-xl border border-slate-200 p-5"
                >
                  <p className="text-sm font-semibold text-slate-500">
                    {currency}
                  </p>

                  <div className="mt-5 flex items-center gap-2 text-slate-500">
                    <ArrowUpRight size={17} />
                    <span className="text-sm">Total outstanding</span>
                  </div>

                  <p className="mt-1 text-2xl font-semibold text-slate-900">
                    {money(totals.outstanding, currency)}
                  </p>

                  <div className="mt-5 flex items-center gap-2 text-rose-600">
                    <ArrowDownRight size={17} />
                    <span className="text-sm">Overdue balance</span>
                  </div>

                  <p className="mt-1 text-xl font-semibold text-rose-700">
                    {money(totals.overdue, currency)}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-6 py-6">
            <h2 className="text-lg font-semibold text-slate-900">
              Outstanding invoices
            </h2>

            <p className="mt-1 text-sm text-slate-500">
              Overdue invoices appear first.
            </p>
          </div>

          {sortedInvoices.length === 0 ? (
            <div className="px-6 py-16 text-center">
              <FileText className="mx-auto text-slate-400" size={30} />

              <h3 className="mt-4 font-medium text-slate-800">
                No invoices to display
              </h3>

              <p className="mt-2 text-sm text-slate-500">
                Import your invoices to start tracking receivables.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-6 py-4 font-medium">Customer</th>
                    <th className="px-6 py-4 font-medium">Invoice</th>
                    <th className="px-6 py-4 font-medium">Due date</th>
                    <th className="px-6 py-4 font-medium">Status</th>
                    <th className="px-6 py-4 text-right font-medium">
                      Outstanding
                    </th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-100">
                  {sortedInvoices.map((invoice) => {
                    const customer = Array.isArray(invoice.customers)
                      ? invoice.customers[0]
                      : invoice.customers;

                    const late = invoice.due_date < today;
                    const days = daysOverdue(invoice.due_date, today);

                    return (
                      <tr key={invoice.id} className="hover:bg-slate-50">
                        <td className="px-6 py-4">
                          <p className="font-medium text-slate-900">
                            {customer?.name ?? "Unknown customer"}
                          </p>

                          {customer?.email && (
                            <p className="mt-1 text-xs text-slate-500">
                              {customer.email}
                            </p>
                          )}
                        </td>

                        <td className="px-6 py-4 font-medium text-slate-700">
                          {invoice.invoice_number}
                        </td>

                        <td className="whitespace-nowrap px-6 py-4 text-slate-600">
                          {dateLabel(invoice.due_date)}
                        </td>

                        <td className="px-6 py-4">
                          {late ? (
                            <span className="inline-flex rounded-full bg-rose-50 px-3 py-1 text-xs font-medium text-rose-700">
                              {days} days overdue
                            </span>
                          ) : (
                            <span className="inline-flex rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700">
                              Open
                            </span>
                          )}
                        </td>

                        <td className="whitespace-nowrap px-6 py-4 text-right font-semibold text-slate-900">
                          {money(
                            Number(invoice.outstanding_amount),
                            invoice.currency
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

        <p className="mt-6 text-xs text-slate-400">
          Showing up to 1,000 outstanding invoices. Accounting integrations are planned.
        </p>
      </div>
    </main>
  );
}

export default function DashboardPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-slate-50">
          <p className="text-sm text-slate-500">
            Loading your workspace...
          </p>
        </main>
      }
    >
      <DashboardPageContent />
    </Suspense>
  );
}
