"use client";

import { useFormStatus } from "react-dom";
import { recordCaseActivity } from "./actions";

function SubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-wait disabled:opacity-60"
    >
      {pending ? "Saving..." : "Save activity"}
    </button>
  );
}

export function ActivityForm({
  caseId,
  allowManualContact,
}: {
  caseId: string;
  allowManualContact: boolean;
}) {
  return (
    <form
      action={recordCaseActivity}
      className="mt-6 rounded-xl border border-slate-200 bg-slate-50 p-5"
    >
      <input type="hidden" name="case_id" value={caseId} />

      <label
        htmlFor="activity_type"
        className="block text-sm font-medium text-slate-700"
      >
        Activity type
      </label>

      <select
        id="activity_type"
        name="activity_type"
        className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900"
        defaultValue="internal_note"
      >
        <option value="internal_note">Internal note</option>
        {allowManualContact && (
          <option value="manual_contact">Manual contact</option>
        )}
      </select>

      <label
        htmlFor="activity_content"
        className="mt-5 block text-sm font-medium text-slate-700"
      >
        Details
      </label>

      <textarea
        id="activity_content"
        name="content"
        required
        minLength={1}
        maxLength={10000}
        rows={4}
        placeholder="Record a note or summarize a customer conversation..."
        className="mt-2 w-full resize-y rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900"
      />

      <p className="mt-2 text-xs text-slate-500">
        Manual contact records an interaction that already happened.
        No message will be sent.
      </p>

      <div className="mt-5">
        <SubmitButton />
      </div>
    </form>
  );
}
