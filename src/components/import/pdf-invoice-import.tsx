"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Papa from "papaparse";
import { parseInvoiceCsv } from "@/lib/import/parse-invoices";

type InvoiceFields = {
  customer_name: string;
  customer_email: string;
  invoice_number: string;
  currency: string;
  total_amount: string;
  outstanding_amount: string;
  issue_date: string;
  due_date: string;
};

const empty: InvoiceFields = {
  customer_name: "",
  customer_email: "",
  invoice_number: "",
  currency: "USD",
  total_amount: "",
  outstanding_amount: "",
  issue_date: "",
  due_date: "",
};

function extractFields(text: string): InvoiceFields {
  const lines = text.split(/\n/).map(x => x.trim()).filter(Boolean);
  const find = (pattern: RegExp) =>
    lines.map(line => line.match(pattern)?.[1]?.trim()).find(Boolean) ?? "";

  const date = (value: string) => {
    if (!value) return "";
    const iso = value.match(/^\d{4}-\d{2}-\d{2}$/);
    if (iso) return value;
    const us = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
    return "";
  };

  const money = (value: string) =>
    value.replace(/[$,\s]/g, "").trim();

  const total = find(
    /(?:^|\s)(?:invoice total|amount due|total due|grand total)\s*[:#]?\s*(?:USD\s*)?(\$?[\d,]+(?:\.\d{2})?)/i
  );

  const email = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i)?.[0] ?? "";

  return {
    ...empty,
    customer_name: find(/^(?:bill to|customer|client)\s*:\s*(.+)$/i),
    customer_email: email,
    invoice_number: find(/^(?:invoice\s*(?:number|no\.?|#)|inv\s*#)\s*:?\s*([A-Z0-9][A-Z0-9/_-]*)/i),
    currency: /\bEUR\b|€/.test(text) ? "EUR" :
      /\bGBP\b|£/.test(text) ? "GBP" : "USD",
    total_amount: money(total),
    issue_date: date(find(/^(?:invoice date|issue date|date issued)\s*:?\s*(\S+)/i)),
    due_date: date(find(/^(?:due date|payment due)\s*:?\s*(\S+)/i)),
  };
}

const fields: { key: keyof InvoiceFields; label: string; required?: boolean }[] = [
  { key: "customer_name", label: "Customer company", required: true },
  { key: "customer_email", label: "Customer email" },
  { key: "invoice_number", label: "Invoice number", required: true },
  { key: "currency", label: "Currency", required: true },
  { key: "total_amount", label: "Invoice total", required: true },
  { key: "outstanding_amount", label: "Verified outstanding balance", required: true },
  { key: "issue_date", label: "Issue date" },
  { key: "due_date", label: "Due date", required: true },
];

export function PdfInvoiceImport() {
  const router = useRouter();
  const [values, setValues] = useState<InvoiceFields>(empty);
  const [filename, setFilename] = useState("");
  const [ready, setReady] = useState(false);
  const [balanceConfirmed, setBalanceConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<keyof InvoiceFields, string>>
  >({});

  async function upload(file?: File) {
    setError("");
    setSuccess("");
    setReady(false);
    setBalanceConfirmed(false);
    setValues(empty);
    setFieldErrors({});
    setFilename(file?.name ?? "");

    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".pdf") || file.size > 5 * 1024 * 1024) {
      setError("Select a PDF file smaller than 5 MB.");
      return;
    }

    setLoading(true);
    try {
      const body = new FormData();
      body.append("file", file);

      const response = await fetch("/api/invoices/extract-pdf", {
        method: "POST",
        body,
      });
      const data = await response.json();

      if (!response.ok) throw new Error(data.error ?? "Extraction failed.");

      setValues(extractFields(data.text));
      setReady(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to read PDF.");
    } finally {
      setLoading(false);
    }
  }

  async function importInvoice() {
    setError("");
    setSuccess("");

    const errors: Partial<Record<keyof InvoiceFields, string>> = {};

    for (const field of fields) {
      if (field.required && !values[field.key].trim()) {
        errors[field.key] = field.key === "outstanding_amount"
          ? "Enter the current unpaid balance, even if it equals the invoice total."
          : "This field is required.";
      }
    }

    for (const key of ["total_amount", "outstanding_amount"] as const) {
      const value = values[key].trim();
      if (value && !/^\d+(?:\.\d{1,2})?$/.test(value)) {
        errors[key] = "Use a number such as 1250.00, without currency symbols or commas.";
      }
    }

    if (!errors.total_amount && !errors.outstanding_amount) {
      const total = Number(values.total_amount);
      const outstanding = Number(values.outstanding_amount);
      if (outstanding > total) {
        errors.outstanding_amount = "Outstanding balance cannot exceed the invoice total.";
      }
    }

    setFieldErrors(errors);

    if (Object.keys(errors).length) {
      setError("Please correct the highlighted fields.");
      return;
    }

    if (!balanceConfirmed) {
      setError("Confirm that you have verified the current unpaid balance.");
      return;
    }

    const csv = Papa.unparse([{
      ...values,
      contact_name: "",
    }]);

    const validation = parseInvoiceCsv(csv);
    if (validation.errors.length) {
      setError(validation.errors.map(e => e.message).join("; "));
      return;
    }

    setLoading(true);
    try {
      const response = await fetch("/api/invoices/import", {
        method: "POST",
        headers: { "Content-Type": "text/csv" },
        body: csv,
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.error +
          (data.duplicates?.length ? ` Duplicates: ${data.duplicates.join(", ")}` : "")
        );
      }

      setSuccess("Invoice imported successfully. No customer email was sent.");
      setReady(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-6">
      <h2 className="text-xl font-semibold text-slate-900">Import a PDF invoice</h2>
      <p className="mt-2 text-sm text-slate-500">
        Upload a text-based invoice PDF. Review all details before saving.
        Scanned PDFs are not supported yet.
      </p>

      <label className="mt-6 flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed border-slate-200 bg-slate-50 px-6 py-10 text-center hover:border-teal-400">
        <span className="font-medium text-slate-900">Choose PDF invoice</span>
        <span className="mt-2 text-sm text-slate-500">Maximum 5 MB, 20 pages</span>
        <input
          type="file"
          accept=".pdf,application/pdf"
          className="sr-only"
          onChange={e => void upload(e.target.files?.[0])}
        />
      </label>

      {filename && <p className="mt-3 text-sm text-slate-500">{filename}</p>}
      {loading && <p className="mt-3 text-sm text-slate-500">Processing...</p>}
      {error && <p role="alert" className="mt-4 text-sm text-rose-700">{error}</p>}
      {success && <p role="status" className="mt-4 text-sm text-teal-700">{success}</p>}

      {ready && (
        <div className="mt-8">
          <h3 className="font-semibold text-slate-900">Review invoice details</h3>
          <p className="mt-2 text-sm text-amber-700">
            Extraction is a best-effort estimate. Check every field against the original invoice.
            Customer email may belong to the issuer rather than the customer.
          </p>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            {fields.map(field => (
              <label key={field.key} className="block">
                <span className="text-sm font-medium text-slate-700">
                  {field.label}{field.required ? " *" : ""}
                </span>
                <input
                  type={field.key.includes("date") ? "date" : "text"}
                  value={values[field.key]}
                  onChange={e => {
                    setValues(current => ({ ...current, [field.key]: e.target.value }));
                    setFieldErrors(current => {
                      const updated = { ...current };
                      delete updated[field.key];
                      return updated;
                    });
                    if (field.key === "outstanding_amount") setBalanceConfirmed(false);
                  }}
                  aria-invalid={Boolean(fieldErrors[field.key])}
                  aria-describedby={fieldErrors[field.key] ? `pdf-error-${field.key}` : undefined}
                  className={`mt-2 w-full rounded-lg border px-3 py-2 text-slate-900 ${
                    fieldErrors[field.key]
                      ? "border-rose-500 bg-rose-50"
                      : "border-slate-300"
                  }`}
                />
                {fieldErrors[field.key] && (
                  <span
                    id={`pdf-error-${field.key}`}
                    className="mt-1 block text-xs text-rose-700"
                  >
                    {fieldErrors[field.key]}
                  </span>
                )}
                {field.key === "outstanding_amount" && (
                  <span className="mt-1 block text-xs text-slate-500">
                    Enter the amount still unpaid. This is not automatically taken from the PDF.
                  </span>
                )}
              </label>
            ))}
          </div>

          <label className="mt-6 flex items-start gap-3 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={balanceConfirmed}
              onChange={e => setBalanceConfirmed(e.target.checked)}
              className="mt-1"
            />
            <span>
              I have verified the current unpaid balance. The original invoice total
              may differ from the amount still owed.
            </span>
          </label>

          <button
            type="button"
            disabled={loading || !balanceConfirmed}
            onClick={() => void importInvoice()}
            className="mt-6 rounded-lg bg-teal-700 px-5 py-3 text-sm font-semibold text-white disabled:opacity-50"
          >
            Confirm and import invoice
          </button>
          <p className="mt-3 text-xs text-slate-500">
            Importing does not send payment reminders or modify accounting software.
          </p>
        </div>
      )}
    </section>
  );
}
