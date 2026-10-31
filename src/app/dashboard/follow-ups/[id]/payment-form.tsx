import { createPaymentCommitment } from "./payment-actions";

export function PaymentForm({
  caseId,
  currency,
}: {
  caseId: string;
  currency: string;
}) {
  return (
    <form
      action={createPaymentCommitment}
      className="mt-5 space-y-4 rounded-xl bg-slate-50 p-5"
    >
      <input type="hidden" name="case_id" value={caseId} />

      <div>
        <label
          htmlFor="payment_amount"
          className="block text-sm font-medium text-slate-700"
        >
          Promised amount ({currency})
        </label>
        <input
          id="payment_amount"
          name="amount"
          type="text"
          inputMode="decimal"
          pattern="[0-9]+(\.[0-9]{1,2})?"
          placeholder="4500.00"
          required
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        />
      </div>

      <div>
        <label
          htmlFor="promised_date"
          className="block text-sm font-medium text-slate-700"
        >
          Promised payment date
        </label>
        <input
          id="promised_date"
          name="promised_date"
          type="date"
          required
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        />
      </div>

      <div>
        <label
          htmlFor="commitment_notes"
          className="block text-sm font-medium text-slate-700"
        >
          Notes (optional)
        </label>
        <textarea
          id="commitment_notes"
          name="notes"
          maxLength={5000}
          rows={3}
          placeholder="Details of the customer's payment promise..."
          className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm"
        />
      </div>

      <button
        type="submit"
        className="rounded-lg bg-teal-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
      >
        Record payment promise
      </button>

      <p className="text-xs leading-5 text-slate-500">
        This records a customer commitment, not a payment.
        The invoice balance will not change.
      </p>
    </form>
  );
}
