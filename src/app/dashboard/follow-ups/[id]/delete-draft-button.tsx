"use client";

import { useFormStatus } from "react-dom";
import { deleteMessageDraft } from "./message-draft-actions";

function DeleteButton() {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} className="rounded-xl border border-red-200 px-4 py-2.5 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">{pending ? "Deleting…" : "Delete"}</button>;
}

export function DeleteDraftButton({ caseId, draftId }: { caseId: string; draftId: string }) {
  return <form action={deleteMessageDraft} onSubmit={(event) => {
    if (!window.confirm("Delete this draft permanently? This cannot be undone.")) event.preventDefault();
  }}>
    <input type="hidden" name="case_id" value={caseId} />
    <input type="hidden" name="draft_id" value={draftId} />
    <DeleteButton />
  </form>;
}
