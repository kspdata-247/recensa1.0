"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { updatePaymentCommitment } from "./payment-actions";

function SaveButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
    >
      {pending ? "Saving..." : "Save outcome"}
    </button>
  );
}

export function PaymentOutcomeForm({
  caseId,
  commitmentId,
}: {
  caseId: string;
  commitmentId: string;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-3 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
      >
        Record outcome
      </button>
    );
  }

  return (
    <form
      action={updatePaymentCommitment}
      className="mt-4 space-y-4 rounded-xl border border-slate-200 bg-slate-50 p-4"
    >
      <input type="hidden" name="case_id" value={caseId} />
      <input type="hidden" name="commitment_id" value={commitmentId} />

      <div>
        <label
          htmlFor={`outcome-${commitmentId}`}
          className="block text-sm font-medium text-slate-700"
        >
          Outcome
        </label>
        <select
          id={`outcome-${commitmentId}`}
          name="outcome"
          required
          defaultValue=""
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="" disabled>
            Select outcome
          </option>
          <option value="fulfilled">Fulfilled (operator reported)</option>
          <option value="missed">Missed</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>

      <div>
        <label
          htmlFor={`outcome-notes-${commitmentId}`}
          className="block text-sm font-medium text-slate-700"
        >
          Explanation
        </label>
        <textarea
          id={`outcome-notes-${commitmentId}`}
          name="outcome_notes"
          required
          maxLength={5000}
          rows={3}
          placeholder="Explain the outcome and how it was established..."
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        />
      </div>

      <p className="text-xs leading-5 text-slate-500">
        Marking a commitment fulfilled does not verify payment or reduce
        the invoice balance.
      </p>

      <div className="flex flex-wrap gap-3">
        <SaveButton />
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
