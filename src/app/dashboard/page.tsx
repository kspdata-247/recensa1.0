import Link from "next/link";
import { InvoicePagination } from "@/components/invoice-pagination";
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
  AlertCircle,
  ArrowRight,
  CheckCircle2,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { loadAllRows } from "@/lib/supabase/load-all-rows";
import { loadOutstandingInvoices } from "@/lib/supabase/paginated-invoices";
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

async function DashboardPageContent({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  await connection();

  const params = await searchParams;
  const rawPage = Array.isArray(params.page)
    ? params.page[0]
    : params.page;
  const parsedPage = Number(rawPage);
  const page =
    rawPage && Number.isSafeInteger(parsedPage) && parsedPage > 0
      ? parsedPage
      : 1;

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

  const invoices = (await loadOutstandingInvoices(
    supabase,
    membership.organization_id
  )) as Invoice[];

  const todayForQueries = new Date().toISOString().slice(0, 10);

  const staleDeliveryCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  const [collectionCases, commitments, disputes, deliveryExceptions, pendingReplies] = await Promise.all([
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("collection_cases")
        .select("id, invoice_id, status, next_follow_up_at")
        .eq("organization_id", membership.organization_id)
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),

    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("payment_commitments")
        .select("id, case_id, promised_date, status")
        .eq("organization_id", membership.organization_id)
        .in("status", ["pending", "missed"])
        .lte("promised_date", todayForQueries)
        .order("promised_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),

    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("invoice_disputes")
        .select("id, case_id, status")
        .eq("organization_id", membership.organization_id)
        .in("status", ["open", "under_review"])
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("collection_message_deliveries")
        .select("id, case_id, status, requested_at, origin, collection_delivery_failure_acknowledgements!left(delivery_id)")
        .eq("organization_id", membership.organization_id)
        .or(`status.eq.unknown,and(status.eq.failed,origin.eq.automatic),and(status.eq.sending,requested_at.lt.${staleDeliveryCutoff})`)
        .is("collection_delivery_failure_acknowledgements", null)
        .order("requested_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),

    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("customer_email_replies")
        .select("id, case_id, received_at")
        .eq("organization_id", membership.organization_id)
        .eq("review_status", "pending")
        .order("received_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
  ]);

  const now = new Date();
  const todayDate = now.toISOString().slice(0, 10);

  const invoiceById = new Map(invoices.map((item) => [item.id, item]));
  const caseById = new Map(collectionCases.map((item) => [item.id, item]));

  type PriorityItem = {
    key: string;
    caseId: string;
    label: string;
    detail: string;
    priority: number;
  };

  const priorityByCase = new Map<string, PriorityItem>();

  const addPriority = (item: PriorityItem) => {
    const collectionCase = caseById.get(item.caseId);

    if (!collectionCase || collectionCase.status === "resolved") {
      return;
    }

    const invoice = invoiceById.get(collectionCase.invoice_id);

    if (!invoice) {
      return;
    }

    const existing = priorityByCase.get(item.caseId);

    if (!existing || item.priority < existing.priority) {
      priorityByCase.set(item.caseId, item);
    }
  };

  for (const delivery of deliveryExceptions) {
    addPriority({
      key: `delivery-${delivery.id}`,
      caseId: delivery.case_id,
      label: delivery.status === "failed"
        ? "Email could not be sent"
        : "Email delivery needs verification",
      detail: delivery.status === "failed"
        ? "Review the delivery problem before sending again"
        : "Check your sent email before attempting another reminder",
      priority: -3,
    });
  }

  for (const reply of pendingReplies) {
    addPriority({
      key: `reply-${reply.id}`,
      caseId: reply.case_id,
      label: "Customer reply received",
      detail: "Review the customer's response",
      priority: -2,
    });
  }

  for (const dispute of disputes) {
    addPriority({
      key: `dispute-${dispute.id}`,
      caseId: dispute.case_id,
      label: "Active invoice dispute",
      detail: "Review dispute before further collection contact",
      priority: 0,
    });
  }

  for (const commitment of commitments) {
    const missed =
      commitment.status === "missed" ||
      commitment.promised_date < todayDate;

    addPriority({
      key: `commitment-${commitment.id}`,
      caseId: commitment.case_id,
      label: missed
        ? "Missed payment commitment"
        : "Payment commitment due today",
      detail: `Promised for ${dateLabel(commitment.promised_date)}`,
      priority: missed ? 1 : 2,
    });
  }

  const blockedCaseIds = new Set([
    ...disputes.map((item) => item.case_id),
    ...commitments.map((item) => item.case_id),
  ]);

  const activeCases = collectionCases.filter(
    (item) =>
      !["resolved", "disputed", "payment_promised"].includes(item.status) &&
      !blockedCaseIds.has(item.id)
  );

  const dueFollowUps = activeCases
    .filter(
      (item) =>
        item.next_follow_up_at &&
        new Date(item.next_follow_up_at).getTime() <= now.getTime()
    )
    .sort(
      (a, b) =>
        new Date(a.next_follow_up_at!).getTime() -
        new Date(b.next_follow_up_at!).getTime()
    );

  for (const item of dueFollowUps) {
    addPriority({
      key: `follow-up-${item.id}`,
      caseId: item.id,
      label: "Follow-up due",
      detail: item.next_follow_up_at
        ? `Scheduled ${new Date(item.next_follow_up_at).toLocaleDateString("en-US")}`
        : "Scheduled follow-up",
      priority: 3,
    });
  }

  const missedCommitments = commitments.filter(
    (item) =>
      item.status === "missed" || item.promised_date < todayDate
  );

  const priorityItems = [...priorityByCase.values()]
    .sort((a, b) => a.priority - b.priority)
    .slice(0, 8);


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

  const agingBuckets = [
    "Not yet due",
    "1–30 days overdue",
    "31–60 days overdue",
    "61–90 days overdue",
    "Over 90 days",
  ];

  const agingByCurrency = new Map<string, number[]>();

  for (const invoice of invoices) {
    const days = daysOverdue(invoice.due_date, today);

    const index =
      days === 0 ? 0 :
      days <= 30 ? 1 :
      days <= 60 ? 2 :
      days <= 90 ? 3 : 4;

    const amounts =
      agingByCurrency.get(invoice.currency) ??
      agingBuckets.map(() => 0);

    amounts[index] += Number(invoice.outstanding_amount);
    agingByCurrency.set(invoice.currency, amounts);
  }

  const agingRows = [...agingByCurrency.entries()].sort(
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

  const currentPage = Math.min(
    Math.max(1, page),
    Math.max(1, Math.ceil(sortedInvoices.length / 50))
  );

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
            <Link href="/dashboard/settings/communications" className="text-sm font-medium text-slate-600 hover:text-teal-700">Preferences</Link>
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
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-teal-700">
                Collection operations
              </p>
              <h2 className="mt-1 text-xl font-semibold text-slate-900">
                Needs attention
              </h2>
              <p className="mt-1 text-sm text-slate-500">
                Customer replies, delivery problems and collection actions requiring your attention.
              </p>
            </div>

            <Link
              href="/dashboard/follow-ups"
              className="inline-flex items-center gap-2 text-sm font-semibold text-teal-700 hover:text-teal-900"
            >
              Open Follow-up Desk <ArrowRight size={16} />
            </Link>
          </div>

          <div className="mt-6 grid gap-3 sm:grid-cols-3">
            {[
              {
                label: "Follow-ups due",
                value: dueFollowUps.length,
                detail: "Scheduled actions due now",
              },
              {
                label: "Missed commitments",
                value: missedCommitments.length,
                detail: "Pending promises past due",
              },
              {
                label: "Active disputes",
                value: disputes.length,
                detail: "Open or under review",
              },
            ].map((metric) => (
              <div
                key={metric.label}
                className="rounded-xl border border-slate-200 bg-slate-50 p-4"
              >
                <p className="text-sm text-slate-500">{metric.label}</p>
                <p className="mt-2 text-2xl font-semibold text-slate-900">
                  {metric.value}
                </p>
                <p className="mt-1 text-xs text-slate-500">{metric.detail}</p>
              </div>
            ))}
          </div>

          <div className="mt-6 overflow-hidden rounded-xl border border-slate-200">
            {priorityItems.length === 0 ? (
              <div className="flex items-center gap-3 px-5 py-7">
                <CheckCircle2 className="text-teal-600" size={22} />
                <div>
                  <p className="font-medium text-slate-900">
                    Nothing requiring attention
                  </p>
                  <p className="mt-1 text-sm text-slate-500">
                    No outstanding actions found in your active collection cases.
                  </p>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {priorityItems.map((item) => {
                  const collectionCase = caseById.get(item.caseId);
                  const invoice = collectionCase
                    ? invoiceById.get(collectionCase.invoice_id)
                    : undefined;

                  return (
                    <Link
                      key={item.key}
                      href={`/dashboard/follow-ups/${item.caseId}`}
                      className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-slate-50"
                    >
                      <div className="flex items-start gap-3">
                        <AlertCircle
                          className="mt-0.5 shrink-0 text-amber-600"
                          size={19}
                        />
                        <div>
                          <p className="text-sm font-semibold text-slate-900">
                            {item.label}
                          </p>
                          <p className="mt-1 text-xs text-slate-500">
                            {invoice
                              ? `Invoice ${invoice.invoice_number} · ${item.detail}`
                              : item.detail}
                          </p>
                        </div>
                      </div>
                      <ArrowRight className="shrink-0 text-slate-400" size={17} />
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-slate-900">
            Receivables aging
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            Outstanding balances grouped by days past due, separately by currency.
          </p>

          {agingRows.length === 0 ? (
            <p className="mt-6 text-sm text-slate-500">
              No outstanding balances to analyze.
            </p>
          ) : (
            <div className="mt-6 space-y-5">
              {agingRows.map(([currency, amounts]) => (
                <div
                  key={currency}
                  className="overflow-hidden rounded-xl border border-slate-200"
                >
                  <div className="bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-800">
                    {currency}
                  </div>
                  <div className="divide-y divide-slate-100">
                    {agingBuckets.map((label, index) => (
                      <div
                        key={label}
                        className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
                      >
                        <span className="text-slate-600">{label}</span>
                        <span className="font-semibold tabular-nums text-slate-900">
                          {money(amounts[index], currency)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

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
              <Link
                href="/dashboard/import"
                className="mt-5 inline-flex rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
              >
                Import your first invoices
              </Link>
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
            <>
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
                  {sortedInvoices
                    .slice((currentPage - 1) * 50, currentPage * 50)
                    .map((invoice) => {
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
              <InvoicePagination
                pathname="/dashboard"
                page={currentPage}
                totalItems={sortedInvoices.length}
              />
            </>
          )}
        </section>

        <p className="mt-6 text-xs text-slate-400">
          Accounting integrations are planned.
        </p>
      </div>
    </main>
  );
}

export default function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {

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
      <DashboardPageContent searchParams={searchParams} />
    </Suspense>
  );
}
