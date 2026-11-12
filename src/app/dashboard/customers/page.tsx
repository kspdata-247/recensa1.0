import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { ArrowLeft, Users } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { loadAllRows } from "@/lib/supabase/load-all-rows";

type Customer = {
  id: string;
  name: string;
  email: string | null;
};

type Invoice = {
  customer_id: string;
  currency: string;
  outstanding_amount: number;
  due_date: string;
  status: string;
};

function money(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

async function CustomersContent() {
  await connection();

  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/login");

  const { data: membership, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();

  if (membershipError) throw new Error("Unable to load workspace.");
  if (!membership) redirect("/onboarding");

  const organizationId = membership.organization_id;

  const [customers, invoices] = await Promise.all([
    loadAllRows<Customer>(async (from, to) =>
      await supabase
        .from("customers")
        .select("id,name,email")
        .eq("organization_id", organizationId)
        .order("id")
        .range(from, to)
    ),
    loadAllRows<Invoice>(async (from, to) =>
      await supabase
        .from("invoices")
        .select("customer_id,currency,outstanding_amount,due_date,status")
        .eq("organization_id", organizationId)
        .neq("status", "void")
        .gt("outstanding_amount", 0)
        .order("id")
        .range(from, to)
    ),
  ]);

  const today = new Date().toISOString().slice(0, 10);
  const todayUtc = Date.parse(`${today}T00:00:00Z`);

  const invoicesByCustomer = new Map<string, Invoice[]>();

  for (const invoice of invoices) {
    const existing = invoicesByCustomer.get(invoice.customer_id) ?? [];
    existing.push(invoice);
    invoicesByCustomer.set(invoice.customer_id, existing);
  }

  const accounts = customers.map((customer) => {
    const customerInvoices = invoicesByCustomer.get(customer.id) ?? [];
    const overdue = customerInvoices.filter(
      (invoice) => invoice.due_date < today
    );

    const balances = new Map<string, number>();
    const overdueBalances = new Map<string, number>();

    for (const invoice of customerInvoices) {
      balances.set(
        invoice.currency,
        (balances.get(invoice.currency) ?? 0) +
          Number(invoice.outstanding_amount)
      );
    }

    for (const invoice of overdue) {
      overdueBalances.set(
        invoice.currency,
        (overdueBalances.get(invoice.currency) ?? 0) +
          Number(invoice.outstanding_amount)
      );
    }

    const oldestOverdueDate = overdue.reduce<string | null>(
      (oldest, invoice) =>
        oldest === null || invoice.due_date < oldest
          ? invoice.due_date
          : oldest,
      null
    );

    const oldestOverdueDays = oldestOverdueDate
      ? Math.floor(
          (todayUtc - Date.parse(`${oldestOverdueDate}T00:00:00Z`)) /
            86400000
        )
      : 0;

    return {
      ...customer,
      invoiceCount: customerInvoices.length,
      overdueCount: overdue.length,
      balances: [...balances.entries()].sort(([a], [b]) => a.localeCompare(b)),
      overdueBalances: [...overdueBalances.entries()].sort(
        ([a], [b]) => a.localeCompare(b)
      ),
      oldestOverdueDays,
    };
  });

  accounts.sort((a, b) =>
    b.oldestOverdueDays - a.oldestOverdueDays ||
    b.overdueCount - a.overdueCount ||
    a.name.localeCompare(b.name)
  );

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
            href="/dashboard"
            className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-teal-700"
          >
            <ArrowLeft size={16} />
            Dashboard
          </Link>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-10">
        <div className="flex items-center gap-3">
          <div className="rounded-xl bg-teal-50 p-3 text-teal-700">
            <Users size={24} />
          </div>

          <div>
            <p className="text-sm font-medium text-teal-700">
              Accounts receivable
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
              Customers
            </h1>
          </div>
        </div>

        <p className="mt-4 text-slate-500">
          Review customer accounts, unpaid invoices, and overdue balances.
        </p>

        <div className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-100 px-6 py-5">
            <h2 className="font-semibold text-slate-900">
              Customer accounts
            </h2>
            <span className="text-sm text-slate-500">
              {customers.length} customers
            </span>
          </div>

          {accounts.length === 0 ? (
            <div className="p-10 text-center">
              <p className="font-medium text-slate-900">
                No customers yet
              </p>
              <p className="mt-2 text-sm text-slate-500">
                Import invoices to create your first customer accounts.
              </p>
              <Link
                href="/dashboard/import"
                className="mt-4 inline-block text-sm font-semibold text-teal-700"
              >
                Import invoices
              </Link>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-6 py-4">Customer</th>
                    <th className="px-6 py-4">Outstanding invoices</th>
                    <th className="px-6 py-4">Overdue</th>
                    <th className="px-6 py-4 text-right">Overdue balance</th>
                    <th className="px-6 py-4 text-right">Outstanding balance</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-100">
                  {accounts.map((customer) => (
                    <tr key={customer.id} className="hover:bg-slate-50">
                      <td className="px-6 py-4">
                        <Link
                          href={`/dashboard/customers/${customer.id}`}
                          className="font-medium text-slate-900 hover:text-teal-700 hover:underline"
                        >
                          {customer.name}
                        </Link>
                        <p className="mt-1 text-xs text-slate-500">
                          {customer.email || "No email provided"}
                        </p>
                      </td>

                      <td className="px-6 py-4 text-slate-700">
                        {customer.invoiceCount}
                      </td>

                      <td className="px-6 py-4">
                        {customer.overdueCount > 0 ? (
                          <span className="font-medium text-rose-700">
                            {customer.overdueCount} overdue<span className="mt-1 block text-xs font-normal text-rose-600">Oldest: {customer.oldestOverdueDays} days</span>
                          </span>
                        ) : (
                          <span className="text-slate-500">None</span>
                        )}
                      </td>

                      <td className="px-6 py-4 text-right">
                        {customer.overdueBalances.length > 0 ? (
                          customer.overdueBalances.map(([currency, amount]) => (
                            <p key={currency} className="font-medium text-rose-700">
                              {money(amount, currency)}
                            </p>
                          ))
                        ) : (
                          <span className="text-slate-400">None</span>
                        )}
                      </td>

                      <td className="px-6 py-4 text-right">
                        {customer.balances.length > 0 ? (
                          customer.balances.map(([currency, amount]) => (
                            <p
                              key={currency}
                              className="font-medium text-slate-900"
                            >
                              {money(amount, currency)}
                            </p>
                          ))
                        ) : (
                          <span className="text-slate-400">No balance</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <p className="mt-5 text-xs text-slate-400">
          Customers are prioritized by oldest overdue invoice, then overdue invoice count.
        </p>
      </div>
    </main>
  );
}

export default function CustomersPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-slate-50 p-10 text-slate-500">
          Loading customers...
        </main>
      }
    >
      <CustomersContent />
    </Suspense>
  );
}
