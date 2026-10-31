import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { ArrowLeft, Users } from "lucide-react";
import { createClient } from "@/lib/supabase/server";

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

  const [customersResult, invoicesResult] = await Promise.all([
    supabase
      .from("customers")
      .select("id,name,email")
      .eq("organization_id", membership.organization_id)
      .order("name")
      .limit(1000),

    supabase
      .from("invoices")
      .select("customer_id,currency,outstanding_amount,due_date,status")
      .eq("organization_id", membership.organization_id)
      .neq("status", "void")
      .gt("outstanding_amount", 0)
      .limit(1000),
  ]);

  if (customersResult.error || invoicesResult.error) {
    throw new Error("Unable to load customer accounts.");
  }

  const customers = (customersResult.data ?? []) as Customer[];
  const invoices = (invoicesResult.data ?? []) as Invoice[];
  const today = new Date().toISOString().slice(0, 10);

  const accounts = customers.map((customer) => {
    const customerInvoices = invoices.filter(
      (invoice) => invoice.customer_id === customer.id
    );

    const overdue = customerInvoices.filter(
      (invoice) => invoice.due_date < today
    );

    const balances = new Map<string, number>();

    for (const invoice of customerInvoices) {
      balances.set(
        invoice.currency,
        (balances.get(invoice.currency) ?? 0) +
          Number(invoice.outstanding_amount)
      );
    }

    return {
      ...customer,
      invoiceCount: customerInvoices.length,
      overdueCount: overdue.length,
      balances: [...balances.entries()],
      hasOverdue: overdue.length > 0,
    };
  });

  accounts.sort((a, b) => {
    if (a.hasOverdue !== b.hasOverdue) return a.hasOverdue ? -1 : 1;
    if (a.invoiceCount !== b.invoiceCount) {
      return b.invoiceCount - a.invoiceCount;
    }
    return a.name.localeCompare(b.name);
  });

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
                            {customer.overdueCount} overdue
                          </span>
                        ) : (
                          <span className="text-slate-500">None</span>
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
          Showing up to 1,000 customers and 1,000 outstanding invoices.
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
