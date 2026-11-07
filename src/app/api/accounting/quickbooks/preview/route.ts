import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import {
  readQuickbooksRecords,
  type QuickbooksCustomer,
  type QuickbooksInvoice,
} from "@/lib/accounting/quickbooks-read";


export async function GET() {
  const supabase = await createClient();

  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { data: memberships, error: membershipError } = await supabase
    .from("organization_members")
    .select("organization_id,role")
    .eq("user_id", user.id)
    .limit(2);

  if (membershipError || !memberships || memberships.length !== 1) {
    return NextResponse.json(
      { error: "Organization unavailable" },
      { status: 403 }
    );
  }

  const membership = memberships[0];

  if (!["owner", "admin"].includes(membership.role)) {
    return NextResponse.json(
      { error: "Insufficient permissions" },
      { status: 403 }
    );
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    return NextResponse.json(
      { error: "Accounting service unavailable" },
      { status: 503 }
    );
  }

  const admin = createAdminClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: connections, error: connectionError } = await admin
    .from("accounting_connections")
    .select("id,external_company_id")
    .eq("organization_id", membership.organization_id)
    .eq("provider", "quickbooks")
    .eq("status", "connected")
    .limit(2);

  if (connectionError || !connections || connections.length !== 1) {
    return NextResponse.json(
      { error: "QuickBooks connection unavailable" },
      { status: 409 }
    );
  }

  const connection = connections[0];

  try {
    const customers = await readQuickbooksRecords<QuickbooksCustomer>(
      connection.id,
      connection.external_company_id,
      "Customer"
    );

    const invoices = await readQuickbooksRecords<QuickbooksInvoice>(
      connection.id,
      connection.external_company_id,
      "Invoice"
    );

    const invoiceNumbers = invoices
      .map((invoice) => invoice.DocNumber?.trim())
      .filter((value): value is string => Boolean(value));

    const diagnostics = {
      missingCurrency: invoices.filter(
        (invoice) => !invoice.CurrencyRef?.value
      ).length,
      missingInvoiceNumber: invoices.filter(
        (invoice) => !invoice.DocNumber?.trim()
      ).length,
      missingDueDate: invoices.filter(
        (invoice) => !invoice.DueDate
      ).length,
      missingCustomerReference: invoices.filter(
        (invoice) => !invoice.CustomerRef?.value
      ).length,
      missingTotal: invoices.filter(
        (invoice) => invoice.TotalAmt == null
      ).length,
      missingBalance: invoices.filter(
        (invoice) => invoice.Balance == null
      ).length,
      duplicateInvoiceNumbers:
        invoiceNumbers.length - new Set(invoiceNumbers).size,
      zeroTotal: invoices.filter(
        (invoice) => invoice.TotalAmt === 0
      ).length,
      zeroBalance: invoices.filter(
        (invoice) => invoice.Balance === 0
      ).length,
      zeroBalanceWithPositiveTotal: invoices.filter(
        (invoice) => invoice.Balance === 0 && (invoice.TotalAmt ?? 0) > 0
      ).length,
      negativeAmounts: invoices.filter(
        (invoice) => (invoice.TotalAmt ?? 0) < 0 ||
          (invoice.Balance ?? 0) < 0
      ).length,
      balanceExceedsTotal: invoices.filter(
        (invoice) => (invoice.Balance ?? 0) > (invoice.TotalAmt ?? 0)
      ).length,
      voidIndicators: invoices.filter((invoice) => {
        const record = invoice as unknown as Record<string, unknown>;
        return record.Voided === true ||
          record.voided === true ||
          record.status === "void" ||
          record.status === "Voided";
      }).length,
    };

    return NextResponse.json(
      {
        connected: true,
        customers: customers.length,
        invoices: invoices.length,
        imported: false,
        diagnostics,
      },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (error) {
    console.error(
      "QuickBooks read-only preview failed",
      error instanceof Error ? error.message : "unknown"
    );

    return NextResponse.json(
      { error: "Could not retrieve QuickBooks records" },
      { status: 502 }
    );
  }
}
