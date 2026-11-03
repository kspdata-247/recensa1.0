"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { sendApprovedMessage } from "./send-message-action";

type Props = {
  caseId: string;
  draftId: string;
  sender: string;
  recipient: string;
};

function SubmitEmailButton({ confirmed }: { confirmed: boolean }) {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={!confirmed || pending}
      aria-busy={pending}
      className="rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {pending ? "Sending…" : "Confirm and send email"}
    </button>
  );
}

export function SendEmailButton({
  caseId,
  draftId,
  sender,
  recipient,
}: Props) {
  const [confirmed, setConfirmed] = useState(false);

  return (
    <details className="mt-4 rounded-xl border border-teal-200 bg-teal-50 p-4">
      <summary className="cursor-pointer text-sm font-semibold text-teal-800">
        Send email
      </summary>

      <div className="mt-4 space-y-3 text-sm">
        <p className="text-slate-600">
          Review the approved message above before sending.
        </p>

        <div className="rounded-lg bg-white p-4">
          <p className="text-slate-500">From</p>
          <p className="break-all font-medium text-slate-900">{sender}</p>

          <p className="mt-3 text-slate-500">To</p>
          <p className="break-all font-medium text-slate-900">{recipient}</p>
        </div>

        <label className="flex cursor-pointer items-start gap-3 text-slate-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            className="mt-1 accent-teal-700"
          />
          <span>
            I have reviewed the recipient and approved message and authorize
            Recensa to send this email now.
          </span>
        </label>

        <form action={sendApprovedMessage}>
          <input type="hidden" name="case_id" value={caseId} />
          <input type="hidden" name="draft_id" value={draftId} />

          <SubmitEmailButton confirmed={confirmed} />
        </form>

        <p className="text-xs text-slate-500">
          This sends one email immediately. Recensa will not automatically
          retry or schedule another message.
        </p>
      </div>
    </details>
  );
}
