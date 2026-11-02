"use client";

import { useFormStatus } from "react-dom";
import { Unplug } from "lucide-react";

type Props = {
  action: (data: FormData) => Promise<void>;
  connectionId: string;
};

function SubmitButton() {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      disabled={pending}
      className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-wait disabled:opacity-60"
    >
      <Unplug size={16} />
      {pending ? "Disconnecting..." : "Disconnect Google"}
    </button>
  );
}

export function DisconnectButton({ action, connectionId }: Props) {
  return (
    <form action={action}>
      <input type="hidden" name="connection_id" value={connectionId} />
      <SubmitButton />
    </form>
  );
}
