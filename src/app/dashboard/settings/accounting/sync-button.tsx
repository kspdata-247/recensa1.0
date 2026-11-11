"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

type SyncResponse = {
  synchronized?: boolean;
  customers_read?: number;
  invoices_read?: number;
  error?: string;
};

export function SyncButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  async function synchronize() {
    if (pending) return;

    setPending(true);
    setMessage("");
    setFailed(false);

    try {
      const response = await fetch("/api/accounting/quickbooks/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
      });

      const result = (await response.json()) as SyncResponse;

      if (!response.ok || !result.synchronized) {
        throw new Error(result.error ?? "Synchronization failed.");
      }

      setMessage(
        `Synchronized ${result.customers_read ?? 0} customers and ${result.invoices_read ?? 0} invoices.`
      );
      router.refresh();
    } catch (error) {
      setFailed(true);
      setMessage(
        error instanceof Error ? error.message : "Synchronization failed."
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mt-5">
      <button
        type="button"
        onClick={synchronize}
        disabled={pending}
        className="inline-flex items-center gap-2 rounded-xl bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800 disabled:cursor-wait disabled:opacity-60"
      >
        <RefreshCw size={16} className={pending ? "animate-spin" : ""} />
        {pending ? "Syncing..." : "Sync now"}
      </button>

      {message && (
        <p
          role="status"
          className={`mt-3 text-sm ${failed ? "text-rose-700" : "text-teal-700"}`}
        >
          {message}
        </p>
      )}
    </div>
  );
}
