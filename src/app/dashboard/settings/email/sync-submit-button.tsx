"use client";

import { useFormStatus } from "react-dom";

export function SyncSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      aria-busy={pending}
      className="w-full rounded-xl bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-wait disabled:opacity-70"
    >
      {pending ? "Checking customer replies…" : "Sync customer replies"}
    </button>
  );
}
