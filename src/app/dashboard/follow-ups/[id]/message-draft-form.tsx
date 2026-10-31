"use client";

import { useState } from "react";
import { saveMessageDraft } from "./message-draft-actions";

type Props = {
  caseId: string;
  draftId?: string;
  initialSubject?: string;
  initialBody?: string;
};

export function MessageDraftForm({
  caseId,
  draftId,
  initialSubject = "",
  initialBody = "",
}: Props) {
  const [subject, setSubject] = useState(initialSubject);
  const [body, setBody] = useState(initialBody);

  return (
    <form action={saveMessageDraft} className="mt-4 space-y-4">
      <input type="hidden" name="case_id" value={caseId} />

      {draftId && (
        <input type="hidden" name="draft_id" value={draftId} />
      )}

      <div>
        <label
          htmlFor={`draft-subject-${draftId ?? "new"}`}
          className="block text-sm font-medium text-slate-700"
        >
          Email subject
        </label>

        <input
          id={`draft-subject-${draftId ?? "new"}`}
          name="subject"
          type="text"
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          required
          maxLength={300}
          className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-teal-600 focus:outline-none"
          placeholder="Follow-up regarding your outstanding invoice"
        />
      </div>

      <div>
        <label
          htmlFor={`draft-body-${draftId ?? "new"}`}
          className="block text-sm font-medium text-slate-700"
        >
          Message
        </label>

        <textarea
          id={`draft-body-${draftId ?? "new"}`}
          name="body"
          value={body}
          onChange={(event) => setBody(event.target.value)}
          required
          maxLength={20000}
          rows={8}
          className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-teal-600 focus:outline-none"
          placeholder="Write your payment reminder..."
        />
      </div>

      <p className="text-xs text-slate-500">
        This message will be saved internally. No email will be sent.
        Editing an approved message requires a new approval.
      </p>

      <button
        type="submit"
        className="rounded-xl bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
      >
        {draftId ? "Save changes" : "Save draft"}
      </button>
    </form>
  );
}
