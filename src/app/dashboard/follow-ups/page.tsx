import Link from "next/link";
import { InvoicePagination } from "@/components/invoice-pagination";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ArrowLeft, ClipboardList } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { loadAllRows } from "@/lib/supabase/load-all-rows";
import { startCollectionCase } from "./actions";

type Customer = {
  id: string;
  name: string;
  email: string | null;
};

type Invoice = {
  id: string;
  invoice_number: string;
  customer_id: string;
  currency: string;
  outstanding_amount: number;
  due_date: string;
  status: string;
  customers: Customer | Customer[] | null;
};

type CollectionCase = {
  id: string;
  invoice_id: string;
  status: string;
  next_follow_up_at: string | null;
};

function formatMoney(value: number, currency: string) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(value);
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
}

function statusLabel(status: string) {
  const labels: Record<string, string> = {
    not_contacted: "Not contacted",
    follow_up_due: "Follow-up due",
    awaiting_reply: "Awaiting reply",
    payment_promised: "Payment promised",
    disputed: "Disputed",
    resolved: "Resolved",
  };

  return labels[status] ?? status.replaceAll("_", " ");
}

function statusClasses(status: string) {
  if (status === "disputed") {
    return "bg-amber-50 text-amber-800";
  }

  if (status === "payment_promised") {
    return "bg-blue-50 text-blue-700";
  }

  if (status === "resolved") {
    return "bg-emerald-50 text-emerald-700";
  }

  if (status === "awaiting_reply") {
    return "bg-violet-50 text-violet-700";
  }

  return "bg-slate-100 text-slate-700";
}

function followUpSchedule(value: string | null, now: Date) {
  if (!value) {
    return { label: "Not scheduled", date: null, overdue: false };
  }

  const scheduled = new Date(value);

  if (!Number.isFinite(scheduled.getTime())) {
    return { label: "Invalid schedule", date: null, overdue: false };
  }

  const date = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(scheduled);

  const scheduledDay = scheduled.toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);

  if (scheduled.getTime() < now.getTime()) {
    return { label: "Overdue", date, overdue: true };
  }

  if (scheduledDay === today) {
    return { label: "Due today", date, overdue: false };
  }

  return { label: "Upcoming", date, overdue: false };
}

async function FollowUpsContent({
  searchParams,
}: {
  searchParams: Promise<{
    page?: string | string[];
    actions?: string | string[];
    upcoming?: string | string[];
    promises?: string | string[];
    disputes?: string | string[];
    customer?: string | string[];
  }>;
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

  const parseQueuePage = (value: string | string[] | undefined) => {
    const raw = Array.isArray(value) ? value[0] : value;
    const parsed = Number(raw);
    return raw && Number.isSafeInteger(parsed) && parsed > 0
      ? parsed
      : 1;
  };

  const rawCustomer = Array.isArray(params.customer)
    ? params.customer[0]
    : params.customer;
  const customerId =
    rawCustomer &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawCustomer)
      ? rawCustomer.toLowerCase()
      : null;

  const requestedActionPage = parseQueuePage(params.actions);
  const requestedUpcomingPage = parseQueuePage(params.upcoming);
  const requestedPromisePage = parseQueuePage(params.promises);
  const requestedDisputePage = parseQueuePage(params.disputes);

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
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1);

  if (membershipError) {
    throw new Error("Unable to load your company.");
  }

  if (!memberships?.length) {
    redirect("/onboarding");
  }

  const organizationId = memberships[0].organization_id;
  const canManage = ["owner", "admin"].includes(memberships[0].role);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  const [invoices, cases, commitments, disputes] = await Promise.all([
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("invoices")
        .select(
          "id,invoice_number,customer_id,currency,outstanding_amount,due_date,status,customers(id,name,email)"
        )
        .eq("organization_id", organizationId)
        .eq("status", "open")
        .gt("outstanding_amount", 0)
        .lt("due_date", today)
        .order("due_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("collection_cases")
        .select("id,invoice_id,status,next_follow_up_at")
        .eq("organization_id", organizationId)
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("payment_commitments")
        .select("id,case_id,promised_date,amount,currency,status")
        .eq("organization_id", organizationId)
        .in("status", ["pending", "missed"])
        .order("promised_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
    loadAllRows(async (from, to) => {
      const { data, error } = await supabase
        .from("invoice_disputes")
        .select("id,case_id,status,reason")
        .eq("organization_id", organizationId)
        .in("status", ["open", "under_review"])
        .order("id", { ascending: true })
        .range(from, to);

      return { data, error };
    }),
  ]);

  const caseByInvoice = new Map(
    (cases as CollectionCase[]).map((item) => [
      item.invoice_id,
      item,
    ])
  );

  const overdueInvoices = (invoices as Invoice[]).filter(
    (invoice) => !customerId || invoice.customer_id === customerId
  );

  const overdueBalances = new Map<string, number>();
  for (const invoice of overdueInvoices) {
    const currency = invoice.currency;
    overdueBalances.set(
      currency,
      (overdueBalances.get(currency) ?? 0) +
        Number(invoice.outstanding_amount)
    );
  }

  const overdueBalanceSummary = [...overdueBalances.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => formatMoney(amount, currency));

  const daysOverdue = (dueDate: string) =>
    Math.max(
      0,
      Math.round(
        (Date.parse(`${today}T00:00:00Z`) -
          Date.parse(`${dueDate}T00:00:00Z`)) /
          86_400_000
      )
    );

  const caseById = new Map(
    (cases as CollectionCase[]).map((item) => [item.id, item])
  );

  const invoiceById = new Map(
    overdueInvoices.map((invoice) => [invoice.id, invoice])
  );

  // Active disputes have their own review queue.
  // Payment commitments are displayed separately below.
  const activeDisputeQueue = disputes
    .filter((item) => {
      const collectionCase = caseById.get(item.case_id);
      return (
        collectionCase &&
        collectionCase.status !== "resolved" &&
        invoiceById.has(collectionCase.invoice_id)
      );
    })
    .map((item) => ({
      id: item.id,
      caseId: item.case_id,
      reason: item.reason,
    }))
    .sort(
      (a, b) =>
        a.caseId.localeCompare(b.caseId) ||
        a.id.localeCompare(b.id)
    );

  // Active disputes and pending commitments pause ordinary reminders,
  // independently of the collection case's cached status.
  const blockedCaseIds = new Set<string>();

  for (const dispute of disputes) {
    blockedCaseIds.add(dispute.case_id);
  }

  for (const commitment of commitments) {
    if (commitment.status === "pending") {
      blockedCaseIds.add(commitment.case_id);
    }
  }

  // Outstanding payment promises requiring an operator review.
  // A past promised date is not automatically a confirmed missed payment.
  const paymentPromiseQueue = commitments
    .filter((item) => {
      const collectionCase = caseById.get(item.case_id);
      if (!collectionCase || collectionCase.status === "resolved") return false;
      if (!invoiceById.has(collectionCase.invoice_id)) return false;

      return (
        item.status === "missed" ||
        (item.status === "pending" && item.promised_date <= today)
      );
    })
    .map((item) => {
      const collectionCase = caseById.get(item.case_id)!;
      const invoice = invoiceById.get(collectionCase.invoice_id)!;

      return {
        id: item.id,
        caseId: item.case_id,
        invoice,
        amount: Number(item.amount),
        currency: item.currency,
        promisedDate: item.promised_date,
        status: item.status,
        overdue: item.promised_date < today,
        hasActiveDispute: disputes.some(
          (dispute) => dispute.case_id === item.case_id
        ),
      };
    })
    .sort(
      (a, b) =>
        Number(b.status === "missed") - Number(a.status === "missed") ||
        a.promisedDate.localeCompare(b.promisedDate) ||
        a.id.localeCompare(b.id)
    );

  const withoutCase = overdueInvoices.filter(
    (invoice) => !caseByInvoice.has(invoice.id)
  ).length;

  const disputedCount = overdueInvoices.filter(
    (invoice) => caseByInvoice.get(invoice.id)?.status === "disputed"
  ).length;

  const promisedCount = overdueInvoices.filter(
    (invoice) => caseByInvoice.get(invoice.id)?.status === "payment_promised"
  ).length;

  type QueueItem = {
    invoice: Invoice;
    collectionCase: CollectionCase | null;
    priority: number;
    label: string;
    scheduledAt: string | null;
  };

  const actionItems: QueueItem[] = [];
  const upcomingItems: QueueItem[] = [];

  for (const invoice of overdueInvoices) {
    const collectionCase = caseByInvoice.get(invoice.id) ?? null;

    if (!collectionCase) {
      actionItems.push({
        invoice,
        collectionCase: null,
        priority: 4,
        label: "Start collection case",
        scheduledAt: null,
      });
      continue;
    }

    if (
      blockedCaseIds.has(collectionCase.id) ||
      ["disputed", "resolved", "payment_promised"].includes(
        collectionCase.status
      )
    ) {
      continue;
    }

    const scheduledAt = collectionCase.next_follow_up_at;
    const scheduledTime = scheduledAt
      ? new Date(scheduledAt).getTime()
      : null;

    if (scheduledTime !== null && Number.isFinite(scheduledTime)) {
      if (scheduledTime <= now.getTime()) {
        actionItems.push({
          invoice,
          collectionCase,
          priority: 1,
          label: "Follow-up overdue",
          scheduledAt,
        });
      } else if (scheduledAt!.slice(0, 10) === today) {
        actionItems.push({
          invoice,
          collectionCase,
          priority: 2,
          label: "Follow up today",
          scheduledAt,
        });
      } else {
        upcomingItems.push({
          invoice,
          collectionCase,
          priority: 5,
          label: "Upcoming",
          scheduledAt,
        });
      }
      continue;
    }

    const unscheduledLabel =
      collectionCase.status === "not_contacted"
        ? "Initial contact needed"
        : collectionCase.status === "awaiting_reply"
          ? "Set next review date"
          : "Follow-up needed";

    actionItems.push({
      invoice,
      collectionCase,
      priority: 3,
      label: unscheduledLabel,
      scheduledAt: null,
    });
  }

  actionItems.sort(
    (a, b) =>
      a.priority - b.priority ||
      (a.scheduledAt ?? a.invoice.due_date).localeCompare(
        b.scheduledAt ?? b.invoice.due_date
      ) ||
      a.invoice.currency.localeCompare(b.invoice.currency) ||
      Number(b.invoice.outstanding_amount) -
        Number(a.invoice.outstanding_amount) ||
      a.invoice.id.localeCompare(b.invoice.id)
  );

  upcomingItems.sort((a, b) =>
    (a.scheduledAt ?? "").localeCompare(b.scheduledAt ?? "")
  );

  const reviewPageSize = 25;
  const promiseTotalPages = Math.max(
    1, Math.ceil(paymentPromiseQueue.length / reviewPageSize)
  );
  const disputeTotalPages = Math.max(
    1, Math.ceil(activeDisputeQueue.length / reviewPageSize)
  );
  const promisePage = Math.min(requestedPromisePage, promiseTotalPages);
  const disputePage = Math.min(requestedDisputePage, disputeTotalPages);

  const queuePageSize = 25;
  const actionTotalPages = Math.max(
    1,
    Math.ceil(actionItems.length / queuePageSize)
  );
  const upcomingTotalPages = Math.max(
    1,
    Math.ceil(upcomingItems.length / queuePageSize)
  );

  const actionPage = Math.min(requestedActionPage, actionTotalPages);
  const upcomingPage = Math.min(requestedUpcomingPage, upcomingTotalPages);

  const queueUrl = (
    key: "actions" | "upcoming" | "promises" | "disputes",
    target: number
  ) => {
    const query = new URLSearchParams();
    const pages = {
      actions: actionPage,
      upcoming: upcomingPage,
      promises: promisePage,
      disputes: disputePage,
    };

    if (customerId) query.set("customer", customerId);
    if (page > 1) query.set("page", String(page));

    for (const [name, value] of Object.entries(pages)) {
      const selected = name === key ? target : value;
      if (selected > 1) query.set(name, String(selected));
    }

    const qs = query.toString();
    return `/dashboard/follow-ups${qs ? `?${qs}` : ""}#${key}-queue`;
  };

  const currentPage = Math.min(
    Math.max(1, page),
    Math.max(1, Math.ceil(overdueInvoices.length / 50))
  );

  return (
    <main className="min-h-screen bg-slate-50">
      <div className="mx-auto max-w-7xl px-6 py-10">
        <Link
          href="/dashboard"
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-teal-700"
        >
          <ArrowLeft size={16} />
          Back to dashboard
        </Link>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <ClipboardList className="text-teal-700" size={27} />
              <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
                Follow-up Desk
              </h1>
            </div>
            <p className="mt-3 text-sm text-slate-500">
              Monitor overdue invoices and collection activity.
            </p>
          </div>

          <Link
            href="/dashboard/customers"
            className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:border-teal-300"
          >
            View customers
          </Link>
        </div>

        {customerId && (
          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50 px-5 py-4">
            <p className="text-sm font-medium text-teal-900">
              Showing collections for one customer
            </p>
            <Link
              href="/dashboard/follow-ups"
              className="text-sm font-semibold text-teal-700 hover:text-teal-900"
            >
              View all customers
            </Link>
          </div>
        )}

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <p className="text-sm font-medium text-slate-500">
            Total overdue balance
          </p>
          <div className="mt-3 flex flex-wrap gap-x-8 gap-y-2">
            {overdueBalanceSummary.length ? (
              overdueBalanceSummary.map((amount) => (
                <p
                  key={amount}
                  className="text-2xl font-semibold tabular-nums text-slate-900"
                >
                  {amount}
                </p>
              ))
            ) : (
              <p className="text-2xl font-semibold text-slate-900">
                No overdue balances
              </p>
            )}
          </div>
          <p className="mt-2 text-xs text-slate-500">
            Outstanding balances on overdue invoices. Currencies are shown separately.
          </p>
        </section>

        <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Overdue invoices", overdueInvoices.length],
            ["Not yet in workflow", withoutCase],
            ["Payment promised", promisedCount],
            ["Disputed", disputedCount],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-2xl border border-slate-200 bg-white p-5"
            >
              <p className="text-sm text-slate-500">{label}</p>
              <p className="mt-3 text-3xl font-semibold text-slate-900">
                {value}
              </p>
            </div>
          ))}
        </div>

        <section id="promises-queue" className="mt-8 rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-6 py-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-slate-900">
                Payment promises requiring review
              </h2>
              <span className="rounded-full bg-amber-50 px-3 py-1 text-sm font-semibold text-amber-800">
                {paymentPromiseQueue.length} to review
              </span>
            </div>
            <p className="mt-1 text-sm text-slate-500">
              Overdue promises, promises due today, and commitments recorded as missed.
              Verify payment before recording an outcome.
            </p>
          </div>

          {paymentPromiseQueue.length === 0 ? (
            <p className="px-6 py-8 text-sm text-slate-500">
              No payment promises currently require review.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {paymentPromiseQueue
                .slice(
                  (promisePage - 1) * reviewPageSize,
                  promisePage * reviewPageSize
                )
                .map((item) => {
                const customer = Array.isArray(item.invoice.customers)
                  ? item.invoice.customers[0]
                  : item.invoice.customers;

                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-4 px-6 py-4"
                  >
                    <div>
                      <p className="font-semibold text-slate-900">
                        {customer?.name ?? "Unknown customer"}
                      </p>
                      <p className="mt-1 text-sm text-slate-500">
                        Invoice {item.invoice.invoice_number} ·{" "}
                        {formatMoney(item.amount, item.currency)}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Promised for {formatDate(item.promisedDate)}
                      </p>
                      {item.hasActiveDispute && (
                        <p className="mt-1 text-xs font-medium text-amber-700">
                          Active dispute — routine contact paused
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-4">
                      <span
                        className={`text-sm font-semibold ${
                          item.status === "missed" || item.overdue
                            ? "text-red-700"
                            : "text-amber-700"
                        }`}
                      >
                        {item.status === "missed"
                          ? "Recorded as missed"
                          : item.overdue
                            ? "Promise date passed — verify outcome"
                            : "Due today"}
                      </span>
                      <Link
                        href={`/dashboard/follow-ups/${item.caseId}`}
                        className="rounded-lg border border-teal-200 px-4 py-2 text-sm font-semibold text-teal-700 hover:bg-teal-50"
                      >
                        Review case
                      </Link>
                    </div>
                  </div>
                );
              })}

            </div>
          )}
        
          {promiseTotalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-6 py-4">
              <span className="text-sm text-slate-500">
                Page {promisePage} of {promiseTotalPages} · {paymentPromiseQueue.length} records
              </span>
              <div className="flex gap-2">
                {promisePage > 1 && (
                  <Link
                    href={queueUrl("promises", promisePage - 1)}
                    className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Previous
                  </Link>
                )}
                {promisePage < promiseTotalPages && (
                  <Link
                    href={queueUrl("promises", promisePage + 1)}
                    className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Next
                  </Link>
                )}
              </div>
            </div>
          )}
</section>

        

        <section id="disputes-queue" className="mt-8 rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-6 py-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-slate-900">
                Active disputes
              </h2>
              <span className="rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold text-slate-700">
                {activeDisputeQueue.length} open
              </span>
            </div>
            <p className="mt-1 text-sm text-slate-500">
              Review unresolved invoice disputes separately from payment promises.
              Routine reminders remain paused while a dispute is active.
            </p>
          </div>

          {activeDisputeQueue.length === 0 ? (
            <p className="px-6 py-8 text-sm text-slate-500">
              No active disputes among overdue invoices.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {activeDisputeQueue
                .slice(
                  (disputePage - 1) * reviewPageSize,
                  disputePage * reviewPageSize
                )
                .map((item) => {
                const collectionCase = caseById.get(item.caseId);
                const invoice = collectionCase
                  ? invoiceById.get(collectionCase.invoice_id)
                  : undefined;

                if (!invoice) return null;

                const customer = Array.isArray(invoice.customers)
                  ? invoice.customers[0]
                  : invoice.customers;

                return (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-4 px-6 py-4"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900">
                        {customer?.name ?? "Unknown customer"}
                      </p>
                      <p className="mt-1 text-sm text-slate-600">
                        Invoice {invoice.invoice_number}
                      </p>
                      <p className="mt-1 break-words text-xs text-slate-500">
                        {item.reason ?? "Review the dispute details"}
                      </p>
                    </div>
                    <Link
                      href={`/dashboard/follow-ups/${item.caseId}`}
                      className="rounded-lg border border-teal-200 px-4 py-2 text-sm font-semibold text-teal-700 hover:bg-teal-50"
                    >
                      Review dispute
                    </Link>
                  </div>
                );
              })}

            </div>
          )}
        
          {disputeTotalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-6 py-4">
              <span className="text-sm text-slate-500">
                Page {disputePage} of {disputeTotalPages} · {activeDisputeQueue.length} records
              </span>
              <div className="flex gap-2">
                {disputePage > 1 && (
                  <Link
                    href={queueUrl("disputes", disputePage - 1)}
                    className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Previous
                  </Link>
                )}
                {disputePage < disputeTotalPages && (
                  <Link
                    href={queueUrl("disputes", disputePage + 1)}
                    className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Next
                  </Link>
                )}
              </div>
            </div>
          )}
</section>

        <section id="actions-queue" className="mt-8 rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-6 py-5">
            <h2 className="text-lg font-semibold text-slate-900">
              Action Queue
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Prioritized collection work requiring attention.
              Scheduled future follow-ups are listed separately.
            </p>
          </div>

          {actionItems.length === 0 ? (
            <p className="px-6 py-8 text-sm text-slate-500">
              No collection actions currently require attention.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {actionItems
                .slice(
                  (actionPage - 1) * queuePageSize,
                  actionPage * queuePageSize
                )
                .map((item) => {
                const customer = Array.isArray(item.invoice.customers)
                  ? item.invoice.customers[0]
                  : item.invoice.customers;

                return (
                  <div
                    key={item.invoice.id}
                    className="flex flex-wrap items-center justify-between gap-4 px-6 py-4"
                  >
                    <div>
                      <p className="font-semibold text-slate-900">
                        {customer?.name ?? "Unknown customer"}
                      </p>
                      <p className="mt-1 text-sm text-slate-500">
                        {item.invoice.invoice_number} ·{" "}
                        {formatMoney(
                          item.invoice.outstanding_amount,
                          item.invoice.currency
                        )}
                      </p>
                      <p className="mt-1 text-xs font-medium text-amber-700">
                        {daysOverdue(item.invoice.due_date)} days overdue
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-4">
                      <div>
                        <p className={`text-sm font-semibold ${
                          item.priority === 1
                            ? "text-red-700"
                            : item.priority === 2
                              ? "text-amber-700"
                              : "text-slate-700"
                        }`}>
                          {item.label}
                        </p>
                        {item.scheduledAt && (
                          <p className="mt-1 text-xs text-slate-500">
                            {followUpSchedule(item.scheduledAt, now).date}
                          </p>
                        )}
                      </div>

                      {item.collectionCase ? (
                        <Link
                          href={`/dashboard/follow-ups/${item.collectionCase.id}`}
                          className="rounded-lg border border-teal-200 px-4 py-2 text-sm font-semibold text-teal-700 hover:bg-teal-50"
                        >
                          View case
                        </Link>
                      ) : canManage ? (
                        <form action={startCollectionCase}>
                          <input
                            type="hidden"
                            name="invoice_id"
                            value={item.invoice.id}
                          />
                          <button
                            type="submit"
                            className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
                          >
                            Start case
                          </button>
                        </form>
                      ) : (
                        <span className="text-sm text-slate-400">
                          No case
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        {actionTotalPages > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-6 py-4">
            <span className="text-sm text-slate-500">
              Page {actionPage} of {actionTotalPages} · {actionItems.length} actions
            </span>
            <div className="flex gap-2">
              {actionPage > 1 && (
                <Link
                  href={queueUrl("actions", actionPage - 1)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Previous
                </Link>
              )}
              {actionPage < actionTotalPages && (
                <Link
                  href={queueUrl("actions", actionPage + 1)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Next
                </Link>
              )}
            </div>
          </div>
        )}
        </section>

        {upcomingItems.length > 0 && (
          <section id="upcoming-queue" className="mt-6 rounded-2xl border border-slate-200 bg-white">
            <div className="border-b border-slate-100 px-6 py-5">
              <h2 className="font-semibold text-slate-900">
                Upcoming follow-ups
              </h2>
              <p className="mt-1 text-sm text-slate-500">
                Scheduled collection work that is not yet due.
              </p>
            </div>

            <div className="divide-y divide-slate-100">
              {upcomingItems
                .slice(
                  (upcomingPage - 1) * queuePageSize,
                  upcomingPage * queuePageSize
                )
                .map((item) => {
                const customer = Array.isArray(item.invoice.customers)
                  ? item.invoice.customers[0]
                  : item.invoice.customers;

                return (
                  <div
                    key={item.invoice.id}
                    className="flex flex-wrap items-center justify-between gap-4 px-6 py-4"
                  >
                    <div>
                      <p className="font-semibold text-slate-900">
                        {customer?.name ?? "Unknown customer"}
                      </p>
                      <p className="mt-1 text-sm text-slate-500">
                        {item.invoice.invoice_number} ·{" "}
                        {followUpSchedule(item.scheduledAt, now).date}
                      </p>
                    </div>

                    {item.collectionCase && (
                      <Link
                        href={`/dashboard/follow-ups/${item.collectionCase.id}`}
                        className="text-sm font-semibold text-teal-700 hover:text-teal-900"
                      >
                        View case
                      </Link>
                    )}
                  </div>
                );
              })}
            </div>
        {upcomingTotalPages > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-6 py-4">
            <span className="text-sm text-slate-500">
              Page {upcomingPage} of {upcomingTotalPages} · {upcomingItems.length} cases
            </span>
            <div className="flex gap-2">
              {upcomingPage > 1 && (
                <Link
                  href={queueUrl("upcoming", upcomingPage - 1)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Previous
                </Link>
              )}
              {upcomingPage < upcomingTotalPages && (
                <Link
                  href={queueUrl("upcoming", upcomingPage + 1)}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Next
                </Link>
              )}
            </div>
          </div>
        )}
          </section>
        )}

        <div className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-6 py-5">
            <h2 className="font-semibold text-slate-900">
              Overdue invoice queue
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Open invoices with an outstanding balance and a past due date.
            </p>
          </div>

          {overdueInvoices.length === 0 ? (
            <div className="px-6 py-14 text-center text-sm text-slate-500">
              No overdue invoices found.
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-6 py-4 font-semibold">Customer</th>
                    <th className="px-6 py-4 font-semibold">Invoice</th>
                    <th className="px-6 py-4 font-semibold">Due date</th>
                    <th className="px-6 py-4 text-right font-semibold">
                      Outstanding
                    </th>
                    <th className="px-6 py-4 font-semibold">Collection status</th>
                    <th className="px-6 py-4 font-semibold">Next follow-up</th>
                    <th className="px-6 py-4 text-right font-semibold">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {overdueInvoices
                    .slice((currentPage - 1) * 50, currentPage * 50)
                    .map((invoice) => {
                    const customer = Array.isArray(invoice.customers)
                      ? invoice.customers[0]
                      : invoice.customers;

                    const collectionCase = caseByInvoice.get(invoice.id);
                    const status = collectionCase?.status ?? "not_started";
                    const schedule = followUpSchedule(
                      collectionCase?.next_follow_up_at ?? null,
                      now
                    );

                    return (
                      <tr key={invoice.id} className="hover:bg-slate-50">
                        <td className="px-6 py-4">
                          <Link
                            href={`/dashboard/customers/${invoice.customer_id}`}
                            className="font-semibold text-slate-900 hover:text-teal-700"
                          >
                            {customer?.name ?? "Unknown customer"}
                          </Link>
                          {customer?.email && (
                            <p className="mt-1 text-xs text-slate-500">
                              {customer.email}
                            </p>
                          )}
                        </td>
                        <td className="px-6 py-4 text-slate-700">
                          {invoice.invoice_number}
                        </td>
                        <td className="px-6 py-4 text-slate-600">
                          {formatDate(invoice.due_date)}
                          <p className="mt-1 text-xs font-medium text-amber-700">
                            {daysOverdue(invoice.due_date)} days overdue
                          </p>
                        </td>
                        <td className="px-6 py-4 text-right font-semibold tabular-nums text-slate-900">
                          {formatMoney(
                            invoice.outstanding_amount,
                            invoice.currency
                          )}
                        </td>
                        <td className="px-6 py-4">
                          <span
                            className={`inline-flex rounded-full px-3 py-1 text-xs font-semibold ${
                              status === "not_started"
                                ? "bg-slate-100 text-slate-500"
                                : statusClasses(status)
                            }`}
                          >
                            {status === "not_started"
                              ? "Not started"
                              : statusLabel(status)}
                          </span>
                        </td>
                        <td className="px-6 py-4">
                          <span
                            className={`text-xs font-semibold ${
                              schedule.overdue
                                ? "text-red-700"
                                : schedule.label === "Due today"
                                  ? "text-amber-700"
                                  : "text-slate-600"
                            }`}
                          >
                            {schedule.label}
                          </span>
                          {schedule.date && (
                            <p className="mt-1 whitespace-nowrap text-xs text-slate-500">
                              {schedule.date}
                            </p>
                          )}
                        </td>
                        <td className="px-6 py-4 text-right">
                          {collectionCase ? (
                            <Link
                              href={`/dashboard/follow-ups/${collectionCase.id}`}
                              className="font-semibold text-teal-700 hover:text-teal-900"
                            >
                              View case
                            </Link>
                          ) : canManage ? (
                            <form action={startCollectionCase}>
                              <input
                                type="hidden"
                                name="invoice_id"
                                value={invoice.id}
                              />
                              <button
                                type="submit"
                                className="rounded-lg bg-teal-700 px-3 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                              >
                                Start case
                              </button>
                            </form>
                          ) : (
                            <span className="text-xs text-slate-400">
                              No case
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
              <InvoicePagination
                pathname="/dashboard/follow-ups"
                customerId={customerId ?? undefined}
                page={currentPage}
                totalItems={overdueInvoices.length}
              />
            </>
          )}
        </div>

        <p className="mt-5 text-xs text-slate-500">
          Starting a case does not contact the customer or change the invoice balance.
        </p>
      </div>
    </main>
  );
}

export default function FollowUpsPage({
  searchParams,
}: {
  searchParams: Promise<{
    page?: string | string[];
    actions?: string | string[];
    upcoming?: string | string[];
    promises?: string | string[];
    disputes?: string | string[];
    customer?: string | string[];
  }>;
}) {

  return (
    <Suspense fallback={<div className="p-10">Loading Follow-up Desk...</div>}>
      <FollowUpsContent searchParams={searchParams} />
    </Suspense>
  );
}
