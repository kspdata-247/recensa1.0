"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FileSpreadsheet, Upload, AlertCircle, CheckCircle2 } from "lucide-react";
import {
  parseInvoiceCsv,
  type ImportResult,
} from "@/lib/import/parse-invoices";

const MAX_FILE_SIZE = 2 * 1024 * 1024;

const sampleCsv = [
  "customer_name,customer_email,invoice_number,currency,total_amount,outstanding_amount,issue_date,due_date",
  "Example Customer,accounts@example.com,INV-1001,USD,1250.00,1250.00,2026-10-01,2026-10-15",
].join("\\n");

const sampleCsvUrl =
  "data:text/csv;charset=utf-8," + encodeURIComponent(sampleCsv);

export function InvoiceImport() {
  const router = useRouter();
  const [csvText, setCsvText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [importedCount, setImportedCount] = useState<number | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [filename, setFilename] = useState("");
  const [loading, setLoading] = useState(false);
  const [fileError, setFileError] = useState("");

  async function handleFile(file?: File) {
    setResult(null);
    setCsvText("");
    setImportError("");
    setImportedCount(null);
    setFileError("");
    setFilename(file?.name ?? "");

    if (!file) return;

    if (!file.name.toLowerCase().endsWith(".csv")) {
      setFileError("Please select a CSV file.");
      return;
    }

    if (file.size > MAX_FILE_SIZE) {
      setFileError("CSV files must be smaller than 2 MB.");
      return;
    }

    setLoading(true);

    try {
      const text = await file.text();
      const parsed = parseInvoiceCsv(text);
      setCsvText(text);

      if (parsed.totalRows === 0 && parsed.errors.length === 0) {
        setFileError("The CSV contains no invoices.");
      } else {
        setResult(parsed);
      }
    } catch {
      setFileError("Unable to read this CSV file.");
    } finally {
      setLoading(false);
    }
  }

  async function confirmImport() {
    if (!csvText || !result || result.errors.length > 0 ||
        result.invoices.length === 0 || result.invoices.length > 500) return;

    setImporting(true);
    setImportError("");

    try {
      const response = await fetch("/api/invoices/import", {
        method: "POST",
        headers: { "Content-Type": "text/csv" },
        body: csvText,
      });

      const data = await response.json();

      if (!response.ok) {
        const details = Array.isArray(data.details)
          ? data.details.slice(0, 3).map(
              (item: { row: number; message: string }) =>
                `Row ${item.row}: ${item.message}`
            ).join("; ")
          : "";

        const duplicates = Array.isArray(data.duplicates)
          ? ` Duplicate invoices: ${data.duplicates.join(", ")}`
          : "";

        setImportError(
          `${data.error ?? "Import failed."}${duplicates}${details ? ` ${details}` : ""}`
        );
        return;
      }

      setImportedCount(data.imported);
      setCsvText("");
      setResult(null);
      router.refresh();
    } catch {
      setImportError("Unable to connect to the import service.");
    } finally {
      setImporting(false);
    }
  }

  const valid = result !== null &&
    result.errors.length === 0 &&
    result.invoices.length > 0;

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <Link href="/dashboard" className="text-2xl font-bold tracking-tight text-slate-900">
            recensa<span className="text-teal-600">.</span>
          </Link>

          <Link href="/dashboard" className="text-sm font-medium text-slate-600 hover:text-teal-700">
            Back to dashboard
          </Link>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 py-10">
        <p className="text-sm font-medium text-teal-700">Invoice management</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-900">
          Import invoices
        </h1>
        <p className="mt-3 max-w-2xl text-slate-500">
          Upload your accounts receivable CSV to review invoices before importing.
          No follow-up messages will be sent.
        </p>

        <section className="mt-8 grid gap-4 md:grid-cols-3">
          {[
            {
              number: "01",
              title: "Prepare your invoices",
              detail: "Use our CSV template or export outstanding invoices from your accounting system.",
            },
            {
              number: "02",
              title: "Review before importing",
              detail: "We check the file and show any problems before saving invoices.",
            },
            {
              number: "03",
              title: "Start recovering payments",
              detail: "Open the Follow-up Desk to organize overdue invoices and customer contact.",
            },
          ].map((step) => (
            <div
              key={step.number}
              className="rounded-2xl border border-slate-200 bg-white p-5"
            >
              <p className="text-sm font-semibold text-teal-700">
                Step {step.number}
              </p>
              <h2 className="mt-3 font-semibold text-slate-900">
                {step.title}
              </h2>
              <p className="mt-2 text-sm leading-6 text-slate-500">
                {step.detail}
              </p>
            </div>
          ))}
        </section>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-teal-100 bg-teal-50 p-5">
          <div>
            <p className="font-semibold text-slate-900">
              First time importing?
            </p>
            <p className="mt-1 text-sm text-slate-600">
              Download a ready-made example with the correct column names.
              Replace the example invoice with your own records.
            </p>
          </div>
          <a
            href={sampleCsvUrl}
            download="recensa-invoice-template.csv"
            className="rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-teal-800 shadow-sm hover:bg-teal-100"
          >
            Download sample CSV
          </a>
        </div>

        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <label className="flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed border-slate-200 bg-slate-50 px-6 py-12 text-center hover:border-teal-400">
            <Upload size={30} className="text-teal-600" />
            <span className="mt-4 font-medium text-slate-900">
              Choose a CSV file
            </span>
            <span className="mt-2 text-sm text-slate-500">
              Maximum file size: 2 MB
            </span>
            <input
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              onChange={(event) => void handleFile(event.target.files?.[0])}
            />
          </label>

          {filename && (
            <div className="mt-5 flex items-center gap-2 text-sm text-slate-600">
              <FileSpreadsheet size={18} />
              {filename}
            </div>
          )}

          {loading && <p className="mt-4 text-sm text-slate-500">Reading file...</p>}

          {fileError && (
            <p role="alert" className="mt-4 text-sm text-rose-700">
              {fileError}
            </p>
          )}

          <div className="mt-6 rounded-xl bg-slate-50 p-5">
            <h2 className="font-medium text-slate-900">Required CSV columns</h2>
            <p className="mt-2 break-words font-mono text-xs leading-6 text-slate-600">
              customer_name, contact_name, customer_email, invoice_number, currency,
              total_amount, outstanding_amount, issue_date, due_date
            </p>
            <p className="mt-2 text-xs text-slate-500">
              Contact name, customer email, currency, and issue date are optional.
              Dates must use YYYY-MM-DD. Amounts must use plain decimals.
            </p>
          </div>
        </section>

        {importedCount !== null && (
          <div role="status" className="mt-8 rounded-xl border border-teal-200 bg-white p-6">
            <h2 className="font-semibold text-teal-800">
              Successfully imported {importedCount} invoices
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Your invoices are ready. Open the Follow-up Desk to review
              overdue balances and start your first collection case.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <Link
                href="/dashboard/follow-ups"
                className="rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-teal-800"
              >
                Open Follow-up Desk
              </Link>
              <Link
                href="/dashboard"
                className="rounded-lg border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
              >
                View dashboard
              </Link>
            </div>
          </div>
        )}

        {result && (
          <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white">
            <div className="border-b border-slate-100 p-6">
              <div className="flex items-center gap-3">
                {valid ? (
                  <CheckCircle2 className="text-teal-600" size={22} />
                ) : (
                  <AlertCircle className="text-rose-600" size={22} />
                )}
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">
                    {valid ? "File ready for review" : "Validation issues found"}
                  </h2>
                  <p className="mt-1 text-sm text-slate-500">
                    {result.totalRows} rows · {result.invoices.length} valid ·{" "}
                    {result.errors.length} errors
                  </p>
                </div>
              </div>
            </div>

            {result.errors.length > 0 && (
              <div className="border-b border-slate-100 p-6">
                <h3 className="font-medium text-rose-700">Errors to correct</h3>
                <ul className="mt-3 space-y-2 text-sm text-slate-700">
                  {result.errors.slice(0, 50).map((error, index) => (
                    <li key={index}>
                      Row {error.row}: {error.message}
                    </li>
                  ))}
                </ul>
                {result.errors.length > 50 && (
                  <p className="mt-3 text-sm text-slate-500">
                    Showing the first 50 errors.
                  </p>
                )}
              </div>
            )}

            {result.invoices.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-5 py-4">Customer</th>
                      <th className="px-5 py-4">Contact</th>
                      <th className="px-5 py-4">Invoice</th>
                      <th className="px-5 py-4">Due date</th>
                      <th className="px-5 py-4 text-right">Outstanding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.invoices.slice(0, 100).map((invoice) => (
                      <tr key={invoice.rowNumber}>
                        <td className="px-5 py-4">{invoice.customer_name}</td>
                        <td className="px-5 py-4">{invoice.contact_name ?? "—"}</td>
                        <td className="px-5 py-4">{invoice.invoice_number}</td>
                        <td className="px-5 py-4">{invoice.due_date}</td>
                        <td className="px-5 py-4 text-right font-medium">
                          {Number(invoice.outstanding_amount).toFixed(2)} {invoice.currency}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {result.invoices.length > 100 && (
                  <p className="p-5 text-sm text-slate-500">
                    Previewing the first 100 valid invoices.
                  </p>
                )}
              </div>
            )}

            <div className="border-t border-slate-100 p-6">
              {valid && result.invoices.length <= 500 && (
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void confirmImport()}
                  className="rounded-lg bg-teal-700 px-5 py-3 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                >
                  {importing
                    ? "Importing..."
                    : `Confirm import of ${result.invoices.length} invoices`}
                </button>
              )}
              {result.invoices.length > 500 && (
                <p className="text-sm text-rose-700">
                  Imports are limited to 500 invoices per file.
                </p>
              )}
              {importError && (
                <p role="alert" className="mt-4 text-sm text-rose-700">
                  {importError}
                </p>
              )}
              <p className="mt-3 text-sm text-slate-500">
                Importing invoices does not send customer emails.
              </p>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
