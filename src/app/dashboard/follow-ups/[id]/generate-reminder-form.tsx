"use client";

import { useFormStatus } from "react-dom";
import { generateReminder } from "./generate-reminder";

function SubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      aria-disabled={pending}
      className="rounded-xl bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-wait disabled:opacity-60"
    >
      {pending ? "Generating reminder…" : "Generate reminder"}
    </button>
  );
}

export default function GenerateReminderForm({
  caseId,
}: {
  caseId: string;
}) {
  return (
    <form action={generateReminder} className="mt-4">
      <input type="hidden" name="case_id" value={caseId} />
      <SubmitButton />
    </form>
  );
}
