"use client";

import { useFormStatus } from "react-dom";

export function VerifyDeliveryButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      aria-busy={pending}
      className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {pending ? "Verifying delivery..." : "Verify delivery"}
    </button>
  );
}
