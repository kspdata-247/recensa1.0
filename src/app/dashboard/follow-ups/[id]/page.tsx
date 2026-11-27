import { ResumeFollowUpsButton } from "./resume-follow-ups-button";
import { acknowledgeDeliveryFailure } from "./acknowledge-failure-action";
import { ApproveDraftButton } from "./approve-draft-button";
import { DeleteDraftButton } from "./delete-draft-button";
import { SendEmailButton } from "./send-email-button";
import { verifyPreviousDelivery } from "./verify-delivery-action";
import { VerifyDeliveryButton } from "./verify-delivery-button";
import GenerateReminderForm from "./generate-reminder-form";
import Link from "next/link";
import { Suspense } from "react";
import { redirect, notFound } from "next/navigation";
import { connection } from "next/server";
import {
  ArrowLeft,
  CalendarDays,
  ClipboardList,
  FileText,
  History,
  UserRound,
} from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { loadAllRows } from "@/lib/supabase/load-all-rows";
import { ActivityForm } from "./activity-form";
import { ScheduleFollowUpForm } from "./schedule-form";
import { MessageDraftForm } from "./message-draft-form";
import { approveMessageDraft } from "./message-draft-actions";
import { PaymentForm } from "./payment-form";
import { RecordInvoicePaymentForm } from "./record-invoice-payment-form";
import { ReverseInvoicePaymentForm } from "./reverse-invoice-payment-form";
import { PaymentOutcomeForm } from "./payment-outcome-form";
import { OpenDisputeForm, ResolveDisputeForm } from "./dispute-forms";

type CaseRecord = {
  id: string;
  invoice_id: string;
  status: string;
  created_at: string;
  last_contact_at: string | null;
  next_follow_up_at: string | null;
};

type InvoiceRecord = {
  id: string;
  invoice_number: string;
  customer_id: string;
  currency: string;
  total_amount: number;
  outstanding_amount: number;
  issue_date: string;
  due_date: string;
  status: string;
};

type CustomerRecord = {
  id: string;
  name: string;
  contact_name: string | null;
  email: string | null;
  phone: string | null;
};

type InvoiceDispute = {
  id: string;
  reason: string;
  status: string;
  resolution_notes: string | null;
  opened_at: string;
  resolved_at: string | null;
};

type PaymentCommitment = {
  id: string;
  amount: string;
  currency: string;
  promised_date: string;
  status: string;
  notes: string | null;
  created_at: string;
};

type DeliveryRecord = {
  id: string;
  draft_id: string;
  status: string;
  sender_email: string;
  recipient_email: string;
  requested_at: string;
};

type MessageDraftRecord = {
  id: string;
  subject: string;
  body: string;
  status: string;
  created_at: string;
  approved_at: string | null;
};

type ActivityRecord = {
  id: string;
  activity_type: string;
  content: string;
  created_by: string | null;
  occurred_at: string;
};

function formatMoney(amount: number, currency: string) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(amount);
}

function formatDate(value: string | null | undefined) {
  if (!value) return "Not available";

  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);

  if (Number.isNaN(date.getTime())) return "Invalid date";

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function statusLabel(value: string) {
  const labels: Record<string, string> = {
    not_contacted: "Not contacted",
    follow_up_due: "Follow-up due",
    awaiting_reply: "Awaiting reply",
    payment_promised: "Payment promised",
    disputed: "Disputed",
    resolved: "Resolved",
  };

  return labels[value] ?? value.replaceAll("_", " ");
}

async function CaseDetailContent({
  id,
  timelinePage,
  verification,
}: {
  id: string;
  timelinePage: number;
  verification?: string;
}) {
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
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(1);

  if (membershipError) {
    throw new Error("Unable to verify company membership.");
  }

  if (!memberships?.length) {
    redirect("/onboarding");
  }

  const organizationId = memberships[0].organization_id;
  const canManage = ["owner", "admin"].includes(memberships[0].role);

  const { data: caseData, error: caseError } = await supabase
    .from("collection_cases")
    .select(
      "id,invoice_id,status,created_at,last_contact_at,next_follow_up_at"
    )
    .eq("id", id)
    .eq("organization_id", organizationId)
    .maybeSingle();

  if (caseError) {
    throw new Error("Unable to load collection case.");
  }

  if (!caseData) {
    notFound();
  }

  const collectionCase = caseData as CaseRecord;

  const { data: messageDraftData, error: messageDraftError } = await supabase
    .from("collection_message_drafts")
    .select("id,subject,body,status,created_at,approved_at")
    .eq("organization_id", organizationId)
    .eq("case_id", collectionCase.id)
    .order("created_at", { ascending: false })
    .limit(50);

  if (messageDraftError) {
    throw new Error("Unable to load message drafts.");
  }

  const messageDrafts = (messageDraftData ?? []) as MessageDraftRecord[];

  const [deliveries, mailboxResult] = await Promise.all([
    loadAllRows<DeliveryRecord>(async (from, to) =>
      await supabase
        .from("collection_message_deliveries")
        .select("id,draft_id,status,sender_email,recipient_email,requested_at")
        .eq("organization_id", organizationId)
        .eq("case_id", collectionCase.id)
        .order("requested_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)
    ),
    supabase
      .from("company_email_connections")
      .select("id,email_address")
      .eq("organization_id", organizationId)
      .eq("provider", "google")
      .eq("status", "connected")
      .limit(1)
      .maybeSingle(),
  ]);

  if (mailboxResult.error) {
    throw new Error("Unable to load email connection information.");
  }

  // Deliveries are newest first. Retain the latest record per draft.
  const deliveryByDraft = new Map<string, DeliveryRecord>();

  for (const delivery of deliveries) {
    if (!deliveryByDraft.has(delivery.draft_id)) {
      deliveryByDraft.set(delivery.draft_id, delivery);
    }
  }

  const connectedMailbox = mailboxResult.data;


  const { data: invoiceData, error: invoiceError } = await supabase
    .from("invoices")
    .select(
      "id,invoice_number,customer_id,currency,total_amount,outstanding_amount,issue_date,due_date,status"
    )
    .eq("id", collectionCase.invoice_id)
    .eq("organization_id", organizationId)
    .single();

  if (invoiceError || !invoiceData) {
    throw new Error("Unable to load case invoice.");
  }

  const invoice = invoiceData as InvoiceRecord;

  const { data: unresolvedDelivery, error: unresolvedDeliveryError } =
    await supabase
      .from("collection_message_deliveries")
      .select("id,case_id,status,requested_at,collection_cases!inner(invoices!inner(customer_id))")
      .eq("organization_id", organizationId)
      .eq("collection_cases.invoices.customer_id", invoice.customer_id)
      .in("status", ["sending", "unknown"])
      .order("requested_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();

  if (unresolvedDeliveryError) {
    throw new Error("Unable to verify customer delivery safety.");
  }

  const hasUnresolvedDelivery = unresolvedDelivery !== null;

  const { data: failedDelivery, error: failedDeliveryError } =
    await supabase
      .from("collection_message_deliveries")
      .select("id,error_code,completed_at,gmail_message_id,gmail_thread_id,collection_delivery_failure_acknowledgements!left(delivery_id)")
      .eq("organization_id", organizationId)
      .eq("case_id", collectionCase.id)
      .eq("origin", "automatic")
      .eq("status", "failed")
      .is("collection_delivery_failure_acknowledgements", null)
      .order("requested_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();

  if (failedDeliveryError) {
    throw new Error("Unable to load delivery recovery status.");
  }

  const canResumeFollowUps =
    canManage &&
    !hasUnresolvedDelivery &&
    failedDelivery !== null &&
    failedDelivery.error_code === "preparation_failed" &&
    failedDelivery.completed_at !== null &&
    failedDelivery.gmail_message_id === null &&
    failedDelivery.gmail_thread_id === null;


  const canVerifyDelivery =
    canManage &&
    unresolvedDelivery !== null &&
    unresolvedDelivery.case_id === collectionCase.id &&
    Date.now() - Date.parse(unresolvedDelivery.requested_at) >=
      10 * 60 * 1000;

  const verificationMessages: Record<string, string> = {
    verified: "The previous email was verified in Gmail.",
    already_verified: "This email is already recorded as sent.",
    too_recent: "Please wait ten minutes after the original delivery attempt.",
    mailbox_unavailable: "Reconnect the original mailbox with email reading enabled.",
    unconfirmed: "The original email could not be confirmed. Further reminders remain paused.",
    recording_failed: "Verification could not be recorded. Please try verifying again.",
    unchanged: "The delivery status has changed. Review its current status below.",
  };

  const verificationMessage =
    verification &&
    Object.hasOwn(verificationMessages, verification)
      ? verificationMessages[verification]
      : null;


  const { data: accountingMapping, error: accountingMappingError } =
    await supabase
      .from("accounting_invoice_mappings")
      .select("invoice_id")
      .eq("organization_id", organizationId)
      .eq("invoice_id", invoice.id)
      .limit(1)
      .maybeSingle();

  if (accountingMappingError) {
    throw new Error("Unable to verify invoice accounting ownership.");
  }

  const isAccountingManaged = accountingMapping !== null;

  const { data: invoicePaymentData, error: invoicePaymentError } = await supabase
    .from("invoice_payments")
    .select("id,amount,currency,payment_date,payment_reference,notes,recorded_at")
    .eq("organization_id", organizationId)
    .eq("invoice_id", invoice.id)
    .order("recorded_at", { ascending: false })
    .limit(100);

  if (invoicePaymentError) {
    throw new Error("Unable to load payment history.");
  }

  const invoicePayments = invoicePaymentData ?? [];

  const { data: reversalData, error: reversalError } =
    invoicePayments.length > 0
      ? await supabase
          .from("invoice_payment_reversals")
          .select("payment_id,reason,reversed_at")
          .eq("organization_id", organizationId)
          .in("payment_id", invoicePayments.map((payment) => payment.id))
      : { data: [], error: null };

  if (reversalError) {
    throw new Error("Unable to load payment reversals.");
  }

  const reversalsByPayment = new Map(
    (reversalData ?? []).map((reversal) => [reversal.payment_id, reversal])
  );

  const [
    { data: customerData, error: customerError },
    { data: commitmentData, error: commitmentError },
    { data: disputeData, error: disputeError },
  ] = await Promise.all([
    supabase
      .from("customers")
      .select("id,name,contact_name,email,phone")
      .eq("id", invoice.customer_id)
      .eq("organization_id", organizationId)
      .single(),
    supabase
      .from("payment_commitments")
      .select("id,amount,currency,promised_date,status,notes,created_at")
      .eq("organization_id", organizationId)
      .eq("case_id", collectionCase.id)
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("invoice_disputes")
      .select("id,reason,status,resolution_notes,opened_at,resolved_at")
      .eq("organization_id", organizationId)
      .eq("case_id", collectionCase.id)
      .order("opened_at", { ascending: false })
      .limit(50),
  ]);

  if (customerError || !customerData) {
    throw new Error("Unable to load customer.");
  }

  const customer = customerData as CustomerRecord;
  if (commitmentError) {
    throw new Error("Unable to load payment commitments.");
  }

  if (disputeError) {
    throw new Error("Unable to load invoice disputes.");
  }

  const disputes = (disputeData ?? []) as InvoiceDispute[];
  const hasActiveDispute = disputes.some(
    (dispute) => ["open", "under_review"].includes(dispute.status)
  );

  const commitments = (commitmentData ?? []) as PaymentCommitment[];
  const hasPendingCommitment = commitments.some(
    (commitment) => commitment.status === "pending"
  );

  const activities = await loadAllRows<ActivityRecord>(async (from, to) =>
    await supabase
      .from("collection_activities")
      .select("id,activity_type,content,created_by,occurred_at")
      .eq("organization_id", organizationId)
      .eq("case_id", collectionCase.id)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to)
  );

  const { data: organizationMembers, error: membersError } = await supabase
    .from("organization_members")
    .select("user_id")
    .eq("organization_id", organizationId);

  if (membersError) {
    throw new Error("Unable to load organization members.");
  }

  const memberIds = new Set(
    (organizationMembers ?? []).map((member) => member.user_id)
  );

  const timelineEvents = [
    ...activities.map((activity) => ({
      id: `activity-${activity.id}`,
      timestamp: activity.occurred_at,
      title: statusLabel(activity.activity_type),
      description: activity.content,
      actor:
        activity.created_by === null
          ? "Not recorded"
          : activity.created_by === user.id
            ? "You"
            : memberIds.has(activity.created_by)
              ? "Team member"
              : "Former team member",
      source: "activity" as const,
    })),
    ...deliveries.map((delivery) => ({
      id: `email-${delivery.id}`,
      timestamp: delivery.requested_at,
      title:
        delivery.status === "sent"
          ? "Email accepted by Gmail"
          : delivery.status === "failed"
            ? "Email not sent"
            : delivery.status === "unknown"
              ? "Email outcome unknown"
              : "Email attempt pending",
      description: `${delivery.sender_email} → ${delivery.recipient_email}`,
      actor: "Company mailbox",
      source: "email" as const,
    })),
  ].sort((a, b) =>
    b.timestamp.localeCompare(a.timestamp) ||
    a.id.localeCompare(b.id)
  );

  const timelinePageSize = 50;
  const timelineTotalPages = Math.max(
    1,
    Math.ceil(timelineEvents.length / timelinePageSize)
  );
  const currentTimelinePage = Math.min(
    Math.max(1, timelinePage),
    timelineTotalPages
  );
  const visibleTimelineEvents = timelineEvents.slice(
    (currentTimelinePage - 1) * timelinePageSize,
    currentTimelinePage * timelinePageSize
  );

  return (
    <main className="min-h-screen bg-slate-50">
      <div className="mx-auto max-w-6xl px-6 py-10">
        <Link
          href="/dashboard/follow-ups"
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 hover:text-teal-700"
        >
          <ArrowLeft size={16} />
          Back to Follow-up Desk
        </Link>

        <div className="mt-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <ClipboardList size={27} className="text-teal-700" />
              <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
                Collection case
              </h1>
            </div>
            <p className="mt-3 text-sm text-slate-500">
              Invoice {invoice.invoice_number}
            </p>
          </div>

          <span className="rounded-full bg-teal-50 px-4 py-2 text-sm font-semibold text-teal-800">
            {statusLabel(collectionCase.status)}
          </span>
        </div>

        {canManage &&
          !hasActiveDispute &&
          !hasPendingCommitment &&
          !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
          invoice.status === "open" &&
          Number(invoice.outstanding_amount) > 0 && (
            <a
              href="#communication-desk"
              className="mt-5 inline-flex rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800"
            >
              Prepare payment reminder
            </a>
          )}

        <div className="mt-8 grid gap-5 md:grid-cols-3">
          <div className="rounded-2xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 text-slate-500">
              <UserRound size={18} />
              <span className="text-sm font-medium">Customer</span>
            </div>

            <Link
              href={`/dashboard/customers/${customer.id}`}
              className="mt-4 block text-lg font-semibold text-slate-900 hover:text-teal-700"
            >
              {customer.name}
            </Link>

            {customer.contact_name && (
              <p className="mt-2 text-sm font-medium text-slate-700">
                Contact: {customer.contact_name}
              </p>
            )}
            <p className="mt-2 text-sm text-slate-500">
              {customer.email ?? "No email provided"}
            </p>
            {customer.phone && (
              <p className="mt-1 text-sm text-slate-500">{customer.phone}</p>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 text-slate-500">
              <FileText size={18} />
              <span className="text-sm font-medium">Outstanding balance</span>
            </div>

            <p className="mt-4 text-3xl font-semibold tabular-nums text-slate-900">
              {formatMoney(invoice.outstanding_amount, invoice.currency)}
            </p>

            <p className="mt-2 text-sm text-slate-500">
              Invoice total: {formatMoney(invoice.total_amount, invoice.currency)}
            </p>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2 text-slate-500">
              <CalendarDays size={18} />
              <span className="text-sm font-medium">Invoice dates</span>
            </div>

            <p className="mt-4 text-sm text-slate-700">
              Issued: {formatDate(invoice.issue_date)}
            </p>
            <p className="mt-2 text-sm text-slate-700">
              Due: {formatDate(invoice.due_date)}
            </p>
            <p className="mt-2 text-sm text-slate-500">
              Invoice status: {invoice.status}
            </p>
          </div>
        </div>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-slate-900">
            Received payments
          </h2>
          <p className="mt-2 text-sm text-slate-500">
            Payments recorded in Recensa. Opening balances imported from
            accounting software are not payment records.
          </p>

          {invoicePayments.length === 0 ? (
            <p className="mt-4 text-sm text-slate-500">
              No payments recorded in Recensa.
            </p>
          ) : (
            <div className="mt-5 divide-y divide-slate-100">
              {invoicePayments.map((payment) => (
                <div key={payment.id} className="py-4">
                  <div className="flex flex-wrap justify-between gap-3">
                    <span className="font-semibold text-slate-900">
                      {formatMoney(Number(payment.amount), payment.currency)}
                    </span>
                    <span className="text-sm text-slate-500">
                      Received {formatDate(payment.payment_date)}
                    </span>
                  </div>
                  <p className="mt-2 break-all text-sm text-slate-600">
                    Reference: {payment.payment_reference}
                  </p>
                  {payment.notes && (
                    <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">
                      {payment.notes}
                    </p>
                  )}
                  {reversalsByPayment.has(payment.id) ? (
                    <div className="mt-3 rounded-lg bg-slate-100 p-3 text-sm text-slate-700">
                      <p className="font-semibold">Payment reversed</p>
                      <p className="mt-1 whitespace-pre-wrap">
                        Reason: {reversalsByPayment.get(payment.id)?.reason}
                      </p>
                    </div>
                  ) : canManage && invoice.status !== "void" ? (
                    <ReverseInvoicePaymentForm
                      caseId={collectionCase.id}
                      paymentId={payment.id}
                    />
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {canManage &&
            invoice.status === "open" &&
            Number(invoice.outstanding_amount) > 0 &&
            !hasActiveDispute &&
            !hasPendingCommitment &&
            (isAccountingManaged ? (
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                <p className="text-sm font-semibold text-slate-900">
                  Payments managed in QuickBooks
                </p>
                <p className="mt-1 text-sm text-slate-600">
                  Record payments in QuickBooks. Recensa will update the
                  outstanding balance during the next synchronization.
                </p>
              </div>
            ) : (
              <RecordInvoicePaymentForm
                caseId={collectionCase.id}
                currency={invoice.currency}
                outstanding={Number(invoice.outstanding_amount)}
              />
            ))}
        </section>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-slate-900">
            Invoice disputes
          </h2>
          <p className="mt-2 text-sm text-slate-500">
            Document disputed invoices and track their resolution.
            Routine collection contact is paused while a dispute is active.
          </p>

          {disputes.length > 0 && (
            <div className="mt-5 divide-y divide-slate-100">
              {disputes.map((dispute) => (
                <div key={dispute.id} className="py-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-sm font-semibold text-slate-900">
                      Opened {formatDate(dispute.opened_at)}
                    </p>
                    <span className="text-sm font-medium capitalize text-teal-800">
                      {dispute.status.replaceAll("_", " ")}
                    </span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">
                    {dispute.reason}
                  </p>

                  {dispute.resolution_notes && (
                    <p className="mt-3 whitespace-pre-wrap text-sm text-slate-600">
                      Resolution: {dispute.resolution_notes}
                    </p>
                  )}

                  {canManage &&
                    ["open", "under_review"].includes(dispute.status) && (
                      <ResolveDisputeForm
                        caseId={collectionCase.id}
                        disputeId={dispute.id}
                      />
                    )}
                </div>
              ))}
            </div>
          )}

          {canManage &&
            !hasActiveDispute &&
            !hasPendingCommitment &&
            !["disputed", "resolved"].includes(collectionCase.status) &&
            invoice.status === "open" &&
            Number(invoice.outstanding_amount) > 0 && (
              <OpenDisputeForm caseId={collectionCase.id} />
            )}

          {disputes.length === 0 && !canManage && (
            <p className="mt-5 text-sm text-slate-500">
              No invoice disputes recorded.
            </p>
          )}
        </section>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-slate-900">
            Payment commitments
          </h2>
          <p className="mt-2 text-sm text-slate-500">
            Track customer payment promises separately from verified payments.
          </p>

          {commitments.length > 0 && (
            <div className="mt-5 divide-y divide-slate-100">
              {commitments.map((commitment) => (
                <div
                  key={commitment.id}
                  className="flex flex-wrap justify-between gap-4 py-4"
                >
                  <div>
                    <p className="font-semibold text-slate-900">
                      {formatMoney(
                        Number(commitment.amount),
                        commitment.currency
                      )}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      Promised for {formatDate(commitment.promised_date)}
                    </p>
                    {commitment.status === "pending" &&
                      commitment.promised_date <
                        new Date().toISOString().slice(0, 10) && (
                        <p className="mt-2 text-sm font-semibold text-red-700">
                          Payment promise overdue — review and record outcome
                        </p>
                      )}
                    {commitment.status === "pending" &&
                      commitment.promised_date ===
                        new Date().toISOString().slice(0, 10) && (
                        <p className="mt-2 text-sm font-semibold text-amber-700">
                          Payment promised today
                        </p>
                      )}
                    {commitment.notes && (
                      <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">
                        {commitment.notes}
                      </p>
                    )}
                    {canManage && commitment.status === "pending" && (
                      <PaymentOutcomeForm
                        caseId={collectionCase.id}
                        commitmentId={commitment.id}
                      />
                    )}
                  </div>
                  <span className="text-sm font-medium capitalize text-teal-800">
                    {commitment.status}
                  </span>
                </div>
              ))}
            </div>
          )}

          {canManage &&
            !hasPendingCommitment &&
            !["disputed", "resolved"].includes(collectionCase.status) &&
            invoice.status === "open" &&
            Number(invoice.outstanding_amount) > 0 && (
              <PaymentForm
                caseId={collectionCase.id}
                currency={invoice.currency}
              />
            )}

          {commitments.length === 0 && !canManage && (
            <p className="mt-5 text-sm text-slate-500">
              No payment commitments recorded.
            </p>
          )}
        </section>

        <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <div className="flex items-center gap-2">
            <CalendarDays size={19} className="text-teal-700" />
            <h2 className="text-lg font-semibold text-slate-900">
              Schedule follow-up
            </h2>
          </div>

          <p className="mt-2 text-sm text-slate-500">
            Set the next internal follow-up for this collection case.
          </p>

          {collectionCase.next_follow_up_at && (
            <p className="mt-4 text-sm font-medium text-slate-800">
              Currently scheduled:{" "}
              {new Date(collectionCase.next_follow_up_at).toLocaleString("en-US", {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone: "UTC",
              })}{" "}
              UTC
            </p>
          )}

          {canManage &&
          !hasActiveDispute &&
          !hasPendingCommitment &&
          !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
          invoice.status === "open" &&
          Number(invoice.outstanding_amount) > 0 ? (
            <ScheduleFollowUpForm caseId={collectionCase.id} />
          ) : (
            <p className="mt-4 text-sm text-slate-500">
              Follow-up scheduling is unavailable for this case.
            </p>
          )}
        </section>

        <section id="communication-desk" className="mt-6 scroll-mt-6 rounded-2xl border border-slate-200 bg-white p-6">
          <div className="flex items-center gap-2">
            <FileText size={19} className="text-teal-700" />
            <h2 className="text-lg font-semibold text-slate-900">Communication Desk</h2>
          </div>
          <p className="mt-2 text-sm text-slate-500">
            Prepare and approve payment reminders. Drafts are not sent automatically; sending requires a separate action.
          </p>

          {verificationMessage && (
            <div
              role="status"
              className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700"
            >
              {verificationMessage}
            </div>
          )}


          {failedDelivery && !hasUnresolvedDelivery && (
            <div role="alert" className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4">
              <h3 className="font-semibold text-slate-900">
                Automatic follow-ups paused
              </h3>

              <p className="mt-2 text-sm text-slate-700">
                {canResumeFollowUps
                  ? "The previous reminder was not sent. Resume follow-ups to allow future reminders when eligible."
                  : "A previous delivery failure requires review before automatic follow-ups can continue."}
              </p>

              {canResumeFollowUps && (
                <form action={acknowledgeDeliveryFailure} className="mt-4">
                  <input
                    type="hidden"
                    name="case_id"
                    value={collectionCase.id}
                  />
                  <input
                    type="hidden"
                    name="delivery_id"
                    value={failedDelivery.id}
                  />
                  <ResumeFollowUpsButton />
                  <p className="mt-2 text-xs text-slate-600">
                    This does not send an email immediately.
                  </p>
                </form>
              )}
            </div>
          )}

          {unresolvedDelivery && (
            <div role="alert" className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4">
              <h3 className="font-semibold text-slate-900">
                {unresolvedDelivery.status === "unknown"
                  ? "Email delivery needs verification"
                  : "Email delivery pending"}
              </h3>
              <p className="mt-2 text-sm text-slate-700">
                Further email reminders for this customer are paused
                until the previous delivery is verified.
                Do not resend the previous message.
              </p>
              <p className="mt-2 text-sm text-slate-600">
                Verify the original email through your connected mailbox.
                Verification does not send another email.
              </p>

              {canVerifyDelivery && (
                <form action={verifyPreviousDelivery} className="mt-4">
                  <input
                    type="hidden"
                    name="case_id"
                    value={collectionCase.id}
                  />
                  <input
                    type="hidden"
                    name="delivery_id"
                    value={unresolvedDelivery.id}
                  />
                  <VerifyDeliveryButton />
                </form>
              )}

              {canManage &&
                unresolvedDelivery.case_id === collectionCase.id &&
                !canVerifyDelivery && (
                  <p className="mt-3 text-sm text-slate-600">
                    Verification becomes available ten minutes after
                    the original delivery attempt.
                  </p>
              )}
              {unresolvedDelivery.case_id !== collectionCase.id && (
                <Link
                  href={`/dashboard/follow-ups/${unresolvedDelivery.case_id}#communication-desk`}
                  className="mt-3 inline-block text-sm font-semibold text-teal-700"
                >
                  View affected invoice
                </Link>
              )}
            </div>
          )}

          {canManage && !hasUnresolvedDelivery && !hasActiveDispute && !hasPendingCommitment &&
           !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
           invoice.status === "open" && Number(invoice.outstanding_amount) > 0 ? (
            <div className="mt-6 rounded-xl border border-teal-200 bg-teal-50 p-4">
              <h3 className="font-semibold text-slate-900">Generate payment reminder</h3>
              <p className="mt-1 text-sm text-slate-600">
                Prepare a personalized reminder using invoice details and collection history.
              </p>
              <GenerateReminderForm caseId={collectionCase.id} />
            </div>
          ) : (
            <p className="mt-5 text-sm text-slate-500">Routine message drafting is unavailable for this case.</p>
          )}

          <div className="mt-5">
            <h3 className="font-semibold text-slate-900">Latest saved message</h3>
            {messageDrafts.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">No messages prepared yet.</p>
            ) : (
              <div className="mt-3 rounded-xl border border-slate-200 p-5">
                {(() => {
                  const draft = messageDrafts[0];
                  return <>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="font-medium text-slate-900">{draft.subject}</p>
                        <p className="mt-1 text-xs text-slate-500">Created {new Date(draft.created_at).toLocaleString("en-US")}</p>
                      </div>
                      <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium text-slate-700">
                        {deliveryByDraft.has(draft.id)
  ? ({
      sent: "Accepted by Gmail",
      failed: "Not sent",
      unknown: "Check Gmail - outcome uncertain",
      sending: "Delivery pending - do not resend",
    }[deliveryByDraft.get(draft.id)!.status] ?? "Delivery recorded")
  : draft.status === "approved"
    ? "Approved · Not sent"
    : "Draft · Not sent"}
                      </span>
                    </div>
                    <div className="mt-4 whitespace-pre-wrap rounded-xl bg-slate-50 p-4 text-sm text-slate-700">{draft.body}</div>
                  {deliveryByDraft.has(draft.id) && (() => {
                    const delivery = deliveryByDraft.get(draft.id)!;
                    return (
                      <div className="mt-4 rounded-xl border border-slate-200 p-4 text-sm">
                        <p className="font-semibold text-slate-900">
                          {delivery.status === "sent"
                            ? "Accepted by Gmail"
                            : delivery.status === "failed"
                              ? "Email not sent"
                              : delivery.status === "unknown"
                                ? "Gmail outcome uncertain"
                                : "Delivery status pending"}
                        </p>
                        <p className="mt-2 break-all text-slate-600">
                          {delivery.sender_email} → {delivery.recipient_email}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          Attempted {new Date(delivery.requested_at).toLocaleString("en-US")}
                        </p>
                        {delivery.status !== "sent" && (
                          <p className="mt-2 text-xs text-slate-600">
                            Do not resend this draft. Check the connected
                            mailbox before preparing another reminder.
                          </p>
                        )}
                      </div>
                    );
                  })()}
                  {canManage && !hasUnresolvedDelivery &&
                   draft.status === "approved" &&
                   !deliveryByDraft.has(draft.id) &&
                   connectedMailbox &&
                   customer.email &&
                   !hasActiveDispute &&
                   !hasPendingCommitment &&
                   !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
                   invoice.status === "open" &&
                   Number(invoice.outstanding_amount) > 0 && (
                    <SendEmailButton
                      caseId={collectionCase.id}
                      draftId={draft.id}
                      sender={connectedMailbox.email_address}
                      recipient={customer.email}
                    />
                  )}
                    {canManage && !hasUnresolvedDelivery && !hasActiveDispute && !hasPendingCommitment &&
                     !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
                     invoice.status === "open" && Number(invoice.outstanding_amount) > 0 && !deliveryByDraft.has(draft.id) && (
                      <div className="mt-4 flex flex-wrap items-start gap-3 border-t border-slate-200 pt-4">
                        <details className="w-full">
                          <summary className="cursor-pointer text-sm font-semibold text-teal-700">Edit message</summary>
                          <MessageDraftForm caseId={collectionCase.id} draftId={draft.id} initialSubject={draft.subject} initialBody={draft.body} />
                        </details>
                        {draft.status === "draft" && <>
                          <form action={approveMessageDraft}>
                            <input type="hidden" name="case_id" value={collectionCase.id} />
                            <input type="hidden" name="draft_id" value={draft.id} />
                            <ApproveDraftButton />
                          </form>
                          <DeleteDraftButton caseId={collectionCase.id} draftId={draft.id} />
                        </>}
                      </div>
                    )}
                  </>;
                })()}
              </div>
            )}
          </div>

          {messageDrafts.length > 1 && <details className="mt-7 border-t border-slate-200 pt-5">
            <summary className="cursor-pointer font-semibold text-slate-900">Previous messages ({messageDrafts.length - 1})</summary>
            <div className="mt-4 space-y-4">
              {messageDrafts.slice(1).map((draft) => <div key={draft.id} className="rounded-xl border border-slate-200 p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-slate-900">{draft.subject}</p>
                    <p className="mt-1 text-xs text-slate-500">Created {new Date(draft.created_at).toLocaleString("en-US")}</p>
                  </div>
                  <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium text-slate-700">{deliveryByDraft.has(draft.id)
  ? ({
      sent: "Accepted by Gmail",
      failed: "Not sent",
      unknown: "Check Gmail - outcome uncertain",
      sending: "Delivery pending - do not resend",
    }[deliveryByDraft.get(draft.id)!.status] ?? "Delivery recorded")
  : draft.status === "approved"
    ? "Approved · Not sent"
    : "Draft · Not sent"}</span>
                </div>
                <div className="mt-4 whitespace-pre-wrap rounded-xl bg-slate-50 p-4 text-sm text-slate-700">{draft.body}</div>
                  {deliveryByDraft.has(draft.id) && (() => {
                    const delivery = deliveryByDraft.get(draft.id)!;
                    return (
                      <div className="mt-4 rounded-xl border border-slate-200 p-4 text-sm">
                        <p className="font-semibold text-slate-900">
                          {delivery.status === "sent"
                            ? "Accepted by Gmail"
                            : delivery.status === "failed"
                              ? "Email not sent"
                              : delivery.status === "unknown"
                                ? "Gmail outcome uncertain"
                                : "Delivery status pending"}
                        </p>
                        <p className="mt-2 break-all text-slate-600">
                          {delivery.sender_email} → {delivery.recipient_email}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          Attempted {new Date(delivery.requested_at).toLocaleString("en-US")}
                        </p>
                        {delivery.status !== "sent" && (
                          <p className="mt-2 text-xs text-slate-600">
                            Do not resend this draft. Check the connected
                            mailbox before preparing another reminder.
                          </p>
                        )}
                      </div>
                    );
                  })()}
                  {canManage && !hasUnresolvedDelivery &&
                   draft.status === "approved" &&
                   !deliveryByDraft.has(draft.id) &&
                   connectedMailbox &&
                   customer.email &&
                   !hasActiveDispute &&
                   !hasPendingCommitment &&
                   !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
                   invoice.status === "open" &&
                   Number(invoice.outstanding_amount) > 0 && (
                    <SendEmailButton
                      caseId={collectionCase.id}
                      draftId={draft.id}
                      sender={connectedMailbox.email_address}
                      recipient={customer.email}
                    />
                  )}
                {canManage && !hasUnresolvedDelivery && !hasActiveDispute && !hasPendingCommitment &&
                 !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
                 invoice.status === "open" && Number(invoice.outstanding_amount) > 0 && !deliveryByDraft.has(draft.id) && (
                  <div className="mt-4 flex flex-wrap items-start gap-3 border-t border-slate-200 pt-4">
                    <details className="w-full">
                      <summary className="cursor-pointer text-sm font-semibold text-teal-700">Edit message</summary>
                      <MessageDraftForm caseId={collectionCase.id} draftId={draft.id} initialSubject={draft.subject} initialBody={draft.body} />
                    </details>
                    {draft.status === "draft" && <>
                      <form action={approveMessageDraft}>
                        <input type="hidden" name="case_id" value={collectionCase.id} />
                        <input type="hidden" name="draft_id" value={draft.id} />
                        <ApproveDraftButton />
                      </form>
                      <DeleteDraftButton caseId={collectionCase.id} draftId={draft.id} />
                    </>}
                  </div>
                )}
              </div>)}
            </div>
          </details>}

          {canManage && !hasUnresolvedDelivery && !hasActiveDispute && !hasPendingCommitment &&
           !["disputed", "resolved", "payment_promised"].includes(collectionCase.status) &&
           invoice.status === "open" && Number(invoice.outstanding_amount) > 0 && (
            <details className="mt-7 border-t border-slate-200 pt-5">
              <summary className="cursor-pointer font-semibold text-slate-900">Write a message manually</summary>
              <MessageDraftForm caseId={collectionCase.id} />
            </details>
          )}
        </section>

        <div className="mt-6 grid gap-6 lg:grid-cols-3">
          <section className="rounded-2xl border border-slate-200 bg-white p-6 lg:col-span-2">
            <div className="flex items-center gap-2">
              <History size={19} className="text-teal-700" />
              <h2 className="font-semibold text-slate-900">
                Collection timeline
              </h2>
            </div>

            {canManage && (
              <ActivityForm
                caseId={collectionCase.id}
                allowManualContact={
                  !["disputed", "resolved"].includes(collectionCase.status) &&
                  invoice.status === "open" &&
                  Number(invoice.outstanding_amount) > 0
                }
              />
            )}

            {timelineEvents.length === 0 ? (
              <div className="mt-8 rounded-xl bg-slate-50 px-5 py-10 text-center">
                <p className="font-medium text-slate-700">
                  No activity recorded yet
                </p>
                <p className="mt-2 text-sm text-slate-500">
                  Notes, contacts, payment commitments, and disputes
                  will appear here.
                </p>
              </div>
            ) : (
              <div className="mt-6 divide-y divide-slate-100">
                {visibleTimelineEvents.map((event) => (
                  <div key={event.id} className="py-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold text-slate-800">
                          {event.title}
                        </p>
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500">
                          {event.source === "email" ? "Gmail" : "Case activity"}
                        </span>
                        <span className="text-xs text-slate-500">
                          {event.actor}
                        </span>
                      </div>
                      <span className="text-xs text-slate-500">
                        {new Date(event.timestamp).toLocaleString("en-US")}
                      </span>
                    </div>
                    <p className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-600">
                      {event.description}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {timelineTotalPages > 1 && (
              <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-t border-slate-200 pt-5">
                <p className="text-sm text-slate-500">
                  Page {currentTimelinePage} of {timelineTotalPages}
                  {" · "}
                  {timelineEvents.length} events
                </p>

                <div className="flex gap-2">
                  {currentTimelinePage > 1 && (
                    <Link
                      href={`?timelinePage=${currentTimelinePage - 1}`}
                      className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Previous
                    </Link>
                  )}

                  {currentTimelinePage < timelineTotalPages && (
                    <Link
                      href={`?timelinePage=${currentTimelinePage + 1}`}
                      className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Next
                    </Link>
                  )}
                </div>
              </div>
            )}
          </section>

          <aside className="rounded-2xl border border-slate-200 bg-white p-6">
            <h2 className="font-semibold text-slate-900">Case details</h2>

            <dl className="mt-6 space-y-5 text-sm">
              <div>
                <dt className="text-slate-500">Created</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {formatDate(collectionCase.created_at)}
                </dd>
              </div>

              <div>
                <dt className="text-slate-500">Last contact</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {collectionCase.last_contact_at
                    ? formatDate(collectionCase.last_contact_at)
                    : "Not contacted"}
                </dd>
              </div>

              <div>
                <dt className="text-slate-500">Next follow-up</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {collectionCase.next_follow_up_at
                    ? new Intl.DateTimeFormat("en-US", {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                        timeZone: "UTC",
                        timeZoneName: "short",
                      }).format(new Date(collectionCase.next_follow_up_at))
                    : "Not scheduled"}
                </dd>
              </div>
            </dl>

            <p className="mt-8 border-t border-slate-100 pt-5 text-xs leading-5 text-slate-500">
              Starting a case does not send a message or modify
              the invoice balance.
            </p>
          </aside>
        </div>
      </div>
    </main>
  );
}

async function CaseRouteContent({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    timelinePage?: string | string[];
    verification?: string | string[];
  }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);

  const rawPage = Array.isArray(query.timelinePage)
    ? query.timelinePage[0]
    : query.timelinePage;

  const parsedPage = Number(rawPage);

  const timelinePage =
    rawPage && Number.isSafeInteger(parsedPage) && parsedPage > 0
      ? parsedPage
      : 1;

  const verification = typeof query.verification === "string"
    ? query.verification
    : undefined;

  return (
    <CaseDetailContent
      id={id}
      timelinePage={timelinePage}
      verification={verification}
    />
  );
}

export default function CaseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    timelinePage?: string | string[];
    verification?: string | string[];
  }>;
}) {
  return (
    <Suspense fallback={<div className="p-10">Loading collection case...</div>}>
      <CaseRouteContent params={params} searchParams={searchParams} />
    </Suspense>
  );
}
