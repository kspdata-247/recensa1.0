import { NextRequest, NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import {
  readQuickbooksRecords,
  type QuickbooksCustomer,
  type QuickbooksInvoice,
} from "@/lib/accounting/quickbooks-read";

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  const expectedOrigin = new URL(request.url).origin;

  if (!origin || origin !== expectedOrigin) {
    return NextResponse.json(
      { error: "Invalid request origin" },
      { status: 403 }
    );
  }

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

    // Reject empty snapshots before any database writes.
    if (customers.length === 0 || invoices.length === 0) {
      return NextResponse.json(
        { error: "QuickBooks returned an empty accounting snapshot" },
        { status: 422 }
      );
    }

    // Reject incomplete or ambiguous snapshots before any database writes.
    if (
      customers.some((customer) => !customer.Id?.trim()) ||
      invoices.some(
        (invoice) =>
          !invoice.Id?.trim() ||
          !invoice.DocNumber?.trim() ||
          !invoice.CustomerRef?.value?.trim() ||
          !invoice.DueDate ||
          !invoice.CurrencyRef?.value ||
          invoice.TotalAmt == null ||
          invoice.Balance == null ||
          invoice.TotalAmt <= 0 ||
          invoice.Balance < 0 ||
          invoice.Balance > invoice.TotalAmt ||
          (() => {
            const record = invoice as unknown as Record<string, unknown>;
            const status = String(
              record.status ?? record.Status ?? ""
            ).toLowerCase();

            return (
              record.Voided === true ||
              record.voided === true ||
              status === "void" ||
              status === "voided"
            );
          })()
      )
    ) {
      return NextResponse.json(
        { error: "QuickBooks contains invoices requiring review before synchronization" },
        { status: 422 }
      );
    }

    const customerIds = customers.map((customer) => customer.Id.trim());
    const invoiceIds = invoices.map((invoice) => invoice.Id.trim());
    const invoiceNumbers = invoices.map((invoice) => invoice.DocNumber!.trim());

    if (
      new Set(customerIds).size !== customerIds.length ||
      new Set(invoiceIds).size !== invoiceIds.length
    ) {
      return NextResponse.json(
        { error: "QuickBooks returned duplicate accounting record IDs" },
        { status: 422 }
      );
    }

    const customerIdSet = new Set(customerIds);

    if (
      invoices.some(
        (invoice) => !customerIdSet.has(invoice.CustomerRef!.value!.trim())
      )
    ) {
      return NextResponse.json(
        { error: "QuickBooks invoices reference customers missing from the snapshot" },
        { status: 422 }
      );
    }

    if (new Set(invoiceNumbers).size !== invoiceNumbers.length) {
      return NextResponse.json(
        { error: "QuickBooks contains duplicate invoice numbers" },
        { status: 422 }
      );
    }

    const { data, error } = await admin.rpc("import_quickbooks_snapshot", {
      target_connection_id: connection.id,
      customer_rows: customers,
      invoice_rows: invoices,
    });

    if (error) {
      console.error("QuickBooks import failed:", error.code);
      return NextResponse.json(
        { error: "QuickBooks synchronization failed; no partial import was saved" },
        { status: 422 }
      );
    }

    return NextResponse.json(
      {
        synchronized: true,
        customers_read: customers.length,
        invoices_read: invoices.length,
        result: data,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error(
      "QuickBooks synchronization failed:",
      error instanceof Error ? error.message : "unknown"
    );

    return NextResponse.json(
      { error: "Could not complete QuickBooks synchronization" },
      { status: 502 }
    );
  }
}
