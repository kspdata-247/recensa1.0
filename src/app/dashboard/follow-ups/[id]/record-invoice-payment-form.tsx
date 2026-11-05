"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { recordInvoicePayment } from "./record-invoice-payment-action";

function SubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
    >
      {pending ? "Recording..." : "Record payment"}
    </button>
  );
}

export function RecordInvoicePaymentForm({
  caseId,
  currency,
  outstanding,
}: {
  caseId: string;
  currency: string;
  outstanding: number;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-5 rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white"
      >
        Record received payment
      </button>
    );
  }

  return (
    <form
      action={recordInvoicePayment}
      className="mt-5 space-y-4 rounded-xl border border-slate-200 bg-slate-50 p-5"
    >
      <input type="hidden" name="case_id" value={caseId} />

      <div>
        <label htmlFor="received-amount" className="block text-sm font-medium text-slate-700">
          Amount received ({currency})
        </label>
        <input
          id="received-amount"
          name="amount"
          type="number"
          min="0.01"
          max={outstanding}
          step="0.01"
          required
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
        />
      </div>

      <div>
        <label htmlFor="received-date" className="block text-sm font-medium text-slate-700">
          Payment received date
        </label>
        <input
          id="received-date"
          name="payment_date"
          type="date"
          max={new Date().toISOString().slice(0, 10)}
          required
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
        />
      </div>

      <div>
        <label htmlFor="received-reference" className="block text-sm font-medium text-slate-700">
          Unique bank or transaction reference
        </label>
        <input
          id="received-reference"
          name="payment_reference"
          maxLength={200}
          required
          placeholder="Bank transaction ID"
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
        />
      </div>

      <div>
        <label htmlFor="received-notes" className="block text-sm font-medium text-slate-700">
          Internal notes (optional)
        </label>
        <textarea
          id="received-notes"
          name="notes"
          maxLength={5000}
          rows={2}
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
        />
      </div>

      <label className="flex items-start gap-3 text-sm text-slate-700">
        <input
          type="checkbox"
          name="balance_confirmed"
          value="yes"
          required
          className="mt-1"
        />
        <span>
          I verified that this payment has been received and is not already
          reflected in the outstanding invoice balance.
        </span>
      </label>

      <p className="text-xs text-slate-500">
        This permanently records a payment and reduces the invoice balance.
        No customer email will be sent.
      </p>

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
