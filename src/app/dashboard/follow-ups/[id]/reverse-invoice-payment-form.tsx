"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { reverseInvoicePayment } from "./reverse-invoice-payment-action";

function SubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
    >
      {pending ? "Reversing..." : "Confirm reversal"}
    </button>
  );
}

export function ReverseInvoicePaymentForm({
  caseId,
  paymentId,
}: {
  caseId: string;
  paymentId: string;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-3 text-sm font-medium text-red-700 underline"
      >
        Reverse payment
      </button>
    );
  }

  return (
    <form
      action={reverseInvoicePayment}
      className="mt-4 space-y-4 rounded-xl border border-red-200 bg-red-50 p-4"
    >
      <input type="hidden" name="case_id" value={caseId} />
      <input type="hidden" name="payment_id" value={paymentId} />

      <p className="text-sm text-red-900">
        This restores the payment amount to the invoice balance.
        The original payment and reversal will remain in the audit history.
      </p>

      <div>
        <label htmlFor={`reason-${paymentId}`}
          className="block text-sm font-medium text-slate-700">
          Reason for reversal
        </label>
        <textarea
          id={`reason-${paymentId}`}
          name="reason"
          required
          minLength={5}
          maxLength={2000}
          rows={3}
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
          placeholder="Explain why this payment is being reversed"
        />
      </div>

      <label className="flex items-start gap-3 text-sm text-slate-700">
        <input
          type="checkbox"
          name="confirm_reversal"
          value="yes"
          required
          className="mt-1"
        />
        <span>I confirm this payment must be reversed.</span>
      </label>

      <div className="flex gap-3">
        <SubmitButton />
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="px-3 py-2 text-sm text-slate-600"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
