import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ArrowLeft, Mail, ExternalLink } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { reviewCustomerReply } from "./actions";

type Reply = {
  id: string;
  case_id: string;
  sender_email: string;
  subject: string | null;
  body_text: string | null;
  received_at: string;
  review_status: string;
  reviewed_at: string | null;
};

async function CustomerRepliesContent({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; page?: string }>;
}) {
  await connection();

  const params = await searchParams;
  const status = params.status === "reviewed" ? "reviewed" : "pending";
  const requestedPage = Number(params.page ?? "1");
  const page =
    Number.isSafeInteger(requestedPage) && requestedPage > 0
      ? Math.min(requestedPage, 10000)
      : 1;

  const pageSize = 20;
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) redirect("/login");

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);

  if (membershipError || !memberships || memberships.length !== 1) {
    throw new Error("Unable to identify your organization.");
  }

  const membership = memberships[0];
  const canReview = ["owner", "admin"].includes(membership.role);

  const { data, error, count } = await supabase
    .from("customer_email_replies")
    .select(
      "id,case_id,sender_email,subject,body_text,received_at,review_status,reviewed_at",
      { count: "exact" },
    )
    .eq("organization_id", membership.organization_id)
    .eq("review_status", status)
    .order("received_at", { ascending: false })
    .order("id", { ascending: false })
    .range((page - 1) * pageSize, page * pageSize - 1);

  if (error) throw new Error("Unable to load customer replies.");

  const replies = (data ?? []) as Reply[];
  const caseIds = [...new Set(replies.map((reply) => reply.case_id))];

  const [commitmentsResult, disputesResult] = caseIds.length
    ? await Promise.all([
        supabase
          .from("payment_commitments")
          .select("id,case_id,amount,currency,promised_date,created_at")
          .eq("organization_id", membership.organization_id)
          .in("case_id", caseIds)
          .order("created_at", { ascending: false })
          .limit(500),
        supabase
          .from("invoice_disputes")
          .select("id,case_id,reason,status,opened_at")
          .eq("organization_id", membership.organization_id)
          .in("case_id", caseIds)
          .in("status", ["open", "under_review"])
          .order("opened_at", { ascending: false })
          .limit(500),
      ])
    : [
        { data: [], error: null },
        { data: [], error: null },
      ];

  if (commitmentsResult.error || disputesResult.error) {
    throw new Error("Unable to load related collection records.");
  }

  const commitments = commitmentsResult.data ?? [];
  const disputes = disputesResult.data ?? [];
  const totalPages = Math.max(1, Math.ceil((count ?? 0) / pageSize));

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link
        href="/dashboard"
        className="mb-6 inline-flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft size={16} /> Dashboard
      </Link>

      <div className="mb-7 flex items-center gap-3">
        <div className="rounded-xl bg-slate-100 p-3">
          <Mail className="h-6 w-6 text-slate-700" />
        </div>
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">
            Customer Replies
          </h1>
          <p className="text-sm text-slate-500">
            Review incoming messages before continuing collection follow-ups.
          </p>
        </div>
      </div>

      <nav className="mb-6 flex gap-3">
        {(["pending", "reviewed"] as const).map((item) => (
          <Link
            key={item}
            href={`/dashboard/replies?status=${item}`}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${
              status === item
                ? "bg-slate-900 text-white"
                : "bg-slate-100 text-slate-700 hover:bg-slate-200"
            }`}
          >
            {item === "pending" ? "Pending review" : "Reviewed"}
          </Link>
        ))}
      </nav>

      {replies.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-10 text-center">
          <p className="font-medium text-slate-800">
            No {status === "pending" ? "pending" : "reviewed"} replies
          </p>
          <p className="mt-2 text-sm text-slate-500">
            Customer responses associated with sent reminders will appear here
            after Gmail synchronization.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {replies.map((reply) => (
            <article
              key={reply.id}
              className="rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="break-all text-sm font-semibold text-slate-900">
                    {reply.sender_email}
                  </p>
                  <h2 className="mt-1 font-medium text-slate-800">
                    {reply.subject || "(No subject)"}
                  </h2>
                  <p className="mt-1 text-xs text-slate-500">
                    Received{" "}
                    {new Intl.DateTimeFormat("en-US", {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone: "UTC",
                    }).format(new Date(reply.received_at))}{" "}
                    UTC
                  </p>
                </div>

                <Link
                  href={`/dashboard/follow-ups/${reply.case_id}`}
                  className="inline-flex items-center gap-1 text-sm font-medium text-slate-700 underline"
                >
                  Open collection case <ExternalLink size={14} />
                </Link>
              </div>

              <div className="mt-4 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-4 text-sm text-slate-700">
                {reply.body_text || "No plain-text message content available."}
              </div>

              {reply.review_status === "pending" && canReview ? (
                <form action={reviewCustomerReply} className="mt-4">
                  <input type="hidden" name="reply_id" value={reply.id} />

                  <div className="space-y-3">
                    <div>
                      <label
                        htmlFor={`outcome-${reply.id}`}
                        className="mb-1 block text-sm font-medium text-slate-700"
                      >
                        Review outcome
                      </label>
                      <select
                        id={`outcome-${reply.id}`}
                        name="outcome"
                        required
                        defaultValue=""
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                      >
                        <option value="" disabled>
                          Select an outcome
                        </option>
                        <option value="general_response">
                          General response
                        </option>
                        <option value="payment_inquiry">
                          Payment inquiry
                        </option>
                        <option value="payment_discussion">
                          Payment discussion
                        </option>
                        <option value="dispute">
                          Dispute
                        </option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor={`related-${reply.id}`}
                        className="mb-1 block text-sm font-medium text-slate-700"
                      >
                        Related case record
                      </label>
                      <select
                        id={`related-${reply.id}`}
                        name="related_record_id"
                        defaultValue=""
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                      >
                        <option value="">
                          No related record — general response or payment inquiry
                        </option>
                        {commitments
                          .filter(
                            (item) =>
                              item.case_id === reply.case_id &&
                              item.created_at >= reply.received_at,
                          )
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              Payment commitment: {item.amount} {item.currency},
                              due {item.promised_date}
                            </option>
                          ))}
                        {disputes
                          .filter(
                            (item) =>
                              item.case_id === reply.case_id &&
                              item.opened_at >= reply.received_at,
                          )
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              Dispute: {item.reason.slice(0, 90)}
                            </option>
                          ))}
                      </select>
                      <p className="mt-1 text-xs text-slate-500">
                        Select a payment commitment for Payment discussion,
                        or an open dispute for Dispute. Leave empty for other outcomes.
                      </p>
                    </div>

                    <div>
                      <label
                        htmlFor={`note-${reply.id}`}
                        className="mb-1 block text-sm font-medium text-slate-700"
                      >
                        Review note
                      </label>
                      <textarea
                        id={`note-${reply.id}`}
                        name="note"
                        required
                        minLength={1}
                        maxLength={5000}
                        rows={3}
                        placeholder="Summarize the customer's response and action taken."
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                      />
                    </div>

                    <p className="text-xs text-amber-700">
                      Record any payment commitment or dispute in the collection
                      case before completing this review.
                    </p>

                    <button
                      type="submit"
                      className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700"
                    >
                      Complete review
                    </button>
                  </div>
                </form>
              ) : reply.reviewed_at ? (
                <p className="mt-4 text-xs text-slate-500">
                  Reviewed{" "}
                  {new Intl.DateTimeFormat("en-US", {
                    dateStyle: "medium",
                    timeZone: "UTC",
                  }).format(new Date(reply.reviewed_at))}
                </p>
              ) : null}
            </article>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="mt-6 flex items-center justify-between text-sm">
          <span className="text-slate-500">
            Page {page} of {totalPages}
          </span>
          <div className="flex gap-3">
            {page > 1 && (
              <Link href={`/dashboard/replies?status=${status}&page=${page - 1}`}>
                Previous
              </Link>
            )}
            {page < totalPages && (
              <Link href={`/dashboard/replies?status=${status}&page=${page + 1}`}>
                Next
              </Link>
            )}
          </div>
        </div>
      )}
    </main>
  );
}


export default function CustomerRepliesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; page?: string }>;
}) {
  return (
    <Suspense
      fallback={
        <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
          <p className="text-sm text-slate-500">Loading customer replies...</p>
        </main>
      }
    >
      <CustomerRepliesContent searchParams={searchParams} />
    </Suspense>
  );
}
