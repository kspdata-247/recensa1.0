"use client";

import { useFormStatus } from "react-dom";

export function ApproveDraftButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-xl border border-teal-700 px-4 py-2.5 text-sm font-semibold text-teal-700 hover:bg-teal-50 disabled:cursor-wait disabled:opacity-50"
    >
      {pending ? "Approving…" : "Approve draft"}
    </button>
  );
}
