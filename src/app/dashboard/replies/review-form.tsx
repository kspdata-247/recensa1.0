"use client";

import { useActionState, useState } from "react";
import { reviewCustomerReply } from "./actions";

type Commitment = {
  id: string;
  amount: number;
  currency: string;
  promised_date: string;
};

type Dispute = {
  id: string;
  reason: string;
};

export function ReviewForm({
  replyId,
  commitments,
  disputes,
}: {
  replyId: string;
  commitments: Commitment[];
  disputes: Dispute[];
}) {
  const [outcome, setOutcome] = useState("");
  const [relatedId, setRelatedId] = useState("");
  const [state, formAction, pending] = useActionState(
    reviewCustomerReply,
    { error: "" },
  );

  const needsRecord =
    outcome === "payment_discussion" || outcome === "dispute";

  return (
    <form action={formAction} className="mt-4 space-y-3">
      <input type="hidden" name="reply_id" value={replyId} />

      <div>
        <label className="mb-1 block text-sm font-medium text-slate-700">
          Review outcome
        </label>
        <select
          name="outcome"
          value={outcome}
          required
          onChange={(event) => {
            setOutcome(event.target.value);
            setRelatedId("");
          }}
          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="" disabled>Select an outcome</option>
          <option value="general_response">General response</option>
          <option value="payment_inquiry">Payment inquiry</option>
          <option value="payment_discussion">Payment discussion</option>
          <option value="dispute">Dispute</option>
        </select>
      </div>

      {needsRecord && (
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">
            {outcome === "dispute" ? "Related dispute" : "Related payment commitment"}
          </label>
          <select
            name="related_record_id"
            value={relatedId}
            required
            onChange={(event) => setRelatedId(event.target.value)}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          >
            <option value="" disabled>Select a related record</option>
            {outcome === "payment_discussion"
              ? commitments.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.amount} {item.currency}, due {item.promised_date}
                  </option>
                ))
              : disputes.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.reason.slice(0, 90)}
                  </option>
                ))}
          </select>
        </div>
      )}

      <div>
        <label className="mb-1 block text-sm font-medium text-slate-700">
          Review note
        </label>
        <textarea
          name="note"
          required
          minLength={1}
          maxLength={5000}
          rows={3}
          placeholder="Summarize the customer's response and action taken."
          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
      </div>

      {state.error && (
        <p role="alert" className="text-sm text-red-700">{state.error}</p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {pending ? "Completing review..." : "Complete review"}
      </button>
    </form>
  );
}
