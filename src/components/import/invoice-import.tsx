"use client";

import { useState } from "react";
import Link from "next/link";
import { FileSpreadsheet, Upload, AlertCircle, CheckCircle2 } from "lucide-react";
import {
  parseInvoiceCsv,
  type ImportResult,
} from "@/lib/import/parse-invoices";

const MAX_FILE_SIZE = 2 * 1024 * 1024;

export function InvoiceImport() {
  const [result, setResult] = useState<ImportResult | null>(null);
  const [filename, setFilename] = useState("");
  const [loading, setLoading] = useState(false);
  const [fileError, setFileError] = useState("");

  async function handleFile(file?: File) {
    setResult(null);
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
              customer_name, customer_email, invoice_number, currency,
              total_amount, outstanding_amount, issue_date, due_date
            </p>
            <p className="mt-2 text-xs text-slate-500">
              Customer email, currency, and issue date are optional.
              Dates must use YYYY-MM-DD. Amounts must use plain decimals.
            </p>
          </div>
        </section>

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
                      <th className="px-5 py-4">Invoice</th>
                      <th className="px-5 py-4">Due date</th>
                      <th className="px-5 py-4 text-right">Outstanding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.invoices.slice(0, 100).map((invoice) => (
                      <tr key={invoice.rowNumber}>
                        <td className="px-5 py-4">{invoice.customer_name}</td>
                        <td className="px-5 py-4">{invoice.invoice_number}</td>
                        <td className="px-5 py-4">{invoice.due_date}</td>
                        <td className="px-5 py-4 text-right font-medium">
                          {invoice.outstanding_amount.toFixed(2)} {invoice.currency}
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
              <p className="text-sm text-slate-500">
                Preview only. Database import will be enabled after server-side
                validation and duplicate detection are implemented.
              </p>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
