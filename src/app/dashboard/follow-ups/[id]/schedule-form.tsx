"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { scheduleCaseFollowUp } from "./schedule-actions";

type Props = {
  caseId: string;
};

export function ScheduleFollowUpForm({ caseId }: Props) {
  const router = useRouter();
  const [localDateTime, setLocalDateTime] = useState(() => {
    const date = new Date();
    let remaining = 5;

    while (remaining > 0) {
      date.setDate(date.getDate() + 1);
      if (date.getDay() !== 0 && date.getDay() !== 6) {
        remaining--;
      }
    }

    const pad = (value: number) => String(value).padStart(2, "0");

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  });
  const [error, setError] = useState("");

  function prepareSubmission(formData: FormData) {
    setError("");

    if (!localDateTime) {
      setError("Choose a follow-up date and time.");
      return;
    }

    const timestamp = new Date(localDateTime);

    if (
      !Number.isFinite(timestamp.getTime()) ||
      timestamp.getTime() <= Date.now()
    ) {
      setError("Choose a future follow-up date and time.");
      return;
    }

    formData.set("scheduled_at", timestamp.toISOString());

    return scheduleCaseFollowUp(formData)
      .then(() => {
        router.refresh();
      })
      .catch((error: unknown) => {
        setError(
          error instanceof Error
            ? error.message
            : "Unable to schedule follow-up."
        );
      });
  }

  return (
    <form action={prepareSubmission} className="mt-5 space-y-4">
      <input type="hidden" name="case_id" value={caseId} />

      <div>
        <label
          htmlFor="follow_up_datetime"
          className="block text-sm font-medium text-slate-700"
        >
          Follow-up date and time
        </label>

        <input
          id="follow_up_datetime"
          type="datetime-local"
          value={localDateTime}
          onChange={(event) => {
            setLocalDateTime(event.target.value);
            setError("");
          }}
          required
          className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-teal-600 focus:outline-none"
        />

        <p className="mt-2 text-xs text-slate-500">
          Enter the time in your local timezone. Scheduling creates an internal
          reminder only; no customer message will be sent.
        </p>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}

      <button
        type="submit"
        className="rounded-xl bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
      >
        Schedule follow-up
      </button>
    </form>
  );
}
