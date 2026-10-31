"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { openDispute, resolveDispute } from "./dispute-actions";

function SubmitButton({ label }: { label: string }) {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
    >
      {pending ? "Saving..." : label}
    </button>
  );
}

export function OpenDisputeForm({ caseId }: { caseId: string }) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-5 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
      >
        Open invoice dispute
      </button>
    );
  }

  return (
    <form
      action={openDispute}
      className="mt-5 space-y-4 rounded-xl bg-slate-50 p-5"
    >
      <input type="hidden" name="case_id" value={caseId} />

      <div>
        <label
          htmlFor="dispute-reason"
          className="block text-sm font-medium text-slate-700"
        >
          Reason for dispute
        </label>
        <textarea
          id="dispute-reason"
          name="reason"
          required
          maxLength={5000}
          rows={4}
          placeholder="Describe what the customer is disputing..."
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        />
      </div>

      <p className="text-xs leading-5 text-slate-500">
        Opening a dispute pauses routine collection contact.
        No customer message will be sent.
      </p>

      <div className="flex flex-wrap gap-3">
        <SubmitButton label="Open dispute" />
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

export function ResolveDisputeForm({
  caseId,
  disputeId,
}: {
  caseId: string;
  disputeId: string;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-3 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
      >
        Record dispute outcome
      </button>
    );
  }

  return (
    <form
      action={resolveDispute}
      className="mt-4 space-y-4 rounded-xl bg-slate-50 p-5"
    >
      <input type="hidden" name="case_id" value={caseId} />
      <input type="hidden" name="dispute_id" value={disputeId} />

      <div>
        <label
          htmlFor={`dispute-outcome-${disputeId}`}
          className="block text-sm font-medium text-slate-700"
        >
          Outcome
        </label>
        <select
          id={`dispute-outcome-${disputeId}`}
          name="resolution_status"
          defaultValue=""
          required
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        >
          <option value="" disabled>Select outcome</option>
          <option value="resolved">Resolved</option>
          <option value="rejected">Rejected</option>
        </select>
      </div>

      <div>
        <label
          htmlFor={`dispute-explanation-${disputeId}`}
          className="block text-sm font-medium text-slate-700"
        >
          Resolution explanation
        </label>
        <textarea
          id={`dispute-explanation-${disputeId}`}
          name="resolution_explanation"
          required
          maxLength={5000}
          rows={4}
          placeholder="Describe the review and resolution..."
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        />
      </div>

      <p className="text-xs leading-5 text-slate-500">
        Finalizing the dispute may resume follow-up eligibility.
        This does not adjust the invoice balance or send a message.
      </p>

      <div className="flex flex-wrap gap-3">
        <SubmitButton label="Save dispute outcome" />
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
