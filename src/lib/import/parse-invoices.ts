import Papa from "papaparse";

export type ParsedInvoice = {
  rowNumber: number;
  customer_name: string;
  customer_email: string | null;
  invoice_number: string;
  currency: string;
  total_amount: number;
  outstanding_amount: number;
  issue_date: string | null;
  due_date: string;
};

export type ImportError = {
  row: number;
  message: string;
};

export type ImportResult = {
  invoices: ParsedInvoice[];
  errors: ImportError[];
  totalRows: number;
};

const REQUIRED = [
  "customer_name",
  "invoice_number",
  "total_amount",
  "outstanding_amount",
  "due_date",
];

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

function validAmount(value: string): boolean {
  return /^\d+(?:\.\d{1,2})?$/.test(value);
}

export function parseInvoiceCsv(csv: string): ImportResult {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (header) => header.trim().toLowerCase(),
  });

  const errors: ImportError[] = [];
  const invoices: ParsedInvoice[] = [];

  const headers = parsed.meta.fields ?? [];

  for (const field of REQUIRED) {
    if (!headers.includes(field)) {
      errors.push({
        row: 1,
        message: `Missing required column: ${field}`,
      });
    }
  }

  if (new Set(headers).size !== headers.length) {
    errors.push({
      row: 1,
      message: "Duplicate column headers are not allowed",
    });
  }

  for (const error of parsed.errors) {
    errors.push({
      row: error.row === undefined ? 1 : error.row + 2,
      message: error.message,
    });
  }

  if (errors.length > 0) {
    return { invoices: [], errors, totalRows: parsed.data.length };
  }

  const seenInvoices = new Set<string>();

  parsed.data.forEach((record, index) => {
    const row = index + 2;
    const rowErrors: string[] = [];

    const customer_name = (record.customer_name ?? "").trim();
    const customer_email = (record.customer_email ?? "").trim();
    const invoice_number = (record.invoice_number ?? "").trim();
    const currency = (record.currency ?? "").trim().toUpperCase() || "USD";
    const totalRaw = (record.total_amount ?? "").trim();
    const outstandingRaw = (record.outstanding_amount ?? "").trim();
    const issue_date = (record.issue_date ?? "").trim();
    const due_date = (record.due_date ?? "").trim();

    if (!customer_name || customer_name.length > 200) {
      rowErrors.push("Customer name must contain 1–200 characters");
    }

    if (!invoice_number) {
      rowErrors.push("Invoice number is required");
    }

    if (customer_email && (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer_email) ||
      customer_email.length > 254
    )) {
      rowErrors.push("Invalid customer email");
    }

    if (!/^[A-Z]{3}$/.test(currency)) {
      rowErrors.push("Currency must be a three-letter code");
    }

    if (!validAmount(totalRaw) || !validAmount(outstandingRaw)) {
      rowErrors.push("Amounts must be nonnegative numbers with up to two decimals");
    }

    const total_amount = Number(totalRaw);
    const outstanding_amount = Number(outstandingRaw);

    if (
      Number.isFinite(total_amount) &&
      Number.isFinite(outstanding_amount) &&
      outstanding_amount > total_amount
    ) {
      rowErrors.push("Outstanding amount exceeds total amount");
    }

    if (
      !Number.isSafeInteger(Math.round(total_amount * 100)) ||
      !Number.isSafeInteger(Math.round(outstanding_amount * 100)) ||
      totalRaw.replace(".", "").length > 18 ||
      outstandingRaw.replace(".", "").length > 18
    ) {
      rowErrors.push("Amount exceeds supported precision");
    }

    if (!validDate(due_date)) {
      rowErrors.push("Due date must be a valid YYYY-MM-DD date");
    }

    if (issue_date && !validDate(issue_date)) {
      rowErrors.push("Issue date must be a valid YYYY-MM-DD date");
    }

    if (invoice_number) {
      if (seenInvoices.has(invoice_number)) {
        rowErrors.push("Duplicate invoice number in CSV");
      }
      seenInvoices.add(invoice_number);
    }

    if (rowErrors.length) {
      for (const message of rowErrors) {
        errors.push({ row, message });
      }
      return;
    }

    invoices.push({
      rowNumber: row,
      customer_name,
      customer_email: customer_email || null,
      invoice_number,
      currency,
      total_amount,
      outstanding_amount,
      issue_date: issue_date || null,
      due_date,
    });
  });

  return {
    invoices,
    errors,
    totalRows: parsed.data.length,
  };
}
