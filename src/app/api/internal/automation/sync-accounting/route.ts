import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  readQuickbooksRecords,
  type QuickbooksCustomer,
  type QuickbooksInvoice,
} from "@/lib/accounting/quickbooks-read";

export const maxDuration = 60;

function authorized(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const header = request.headers.get("authorization");
  if (!secret || !header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Mirrors the manual QuickBooks sync's complete-snapshot validation.
// Never import partial, empty, duplicate, voided, or inconsistent snapshots.
function validSnapshot(customers: QuickbooksCustomer[], invoices: QuickbooksInvoice[]) {
  if (!customers.length || !invoices.length) return false;
  if (customers.some(c => !c.Id?.trim())) return false;
  if (invoices.some(i => {
    const record = i as unknown as Record<string, unknown>;
    const status = String(record.status ?? record.Status ?? "").toLowerCase();
    return !i.Id?.trim() || !i.DocNumber?.trim() ||
      !i.CustomerRef?.value?.trim() || !i.DueDate || !i.CurrencyRef?.value ||
      i.TotalAmt == null || i.Balance == null || i.TotalAmt <= 0 ||
      i.Balance < 0 || i.Balance > i.TotalAmt ||
      record.Voided === true || record.voided === true ||
      status === "void" || status === "voided";
  })) return false;
  const customerIds = customers.map(c => c.Id.trim());
  const invoiceIds = invoices.map(i => i.Id.trim());
  const numbers = invoices.map(i => i.DocNumber!.trim());
  return new Set(customerIds).size === customerIds.length &&
    new Set(invoiceIds).size === invoiceIds.length &&
    new Set(numbers).size === numbers.length &&
    invoices.every(i => customerIds.includes(i.CustomerRef!.value!.trim()));
}

// No outbound reminders. One organization per request; no broad multi-tenant writes.
async function handleSync(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return NextResponse.json({ error: "Worker unavailable" }, { status: 503 });
  }
  const admin = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: connectionId, error: claimError } = await admin.rpc("claim_background_sync", {
    target_kind: "accounting",
  });
  if (claimError) return NextResponse.json({ error: "Connection claim failed" }, { status: 503 });
  if (!connectionId) return NextResponse.json({ status: "no_connections_due" });
  const { data: connection, error: connectionError } = await admin
    .from("accounting_connections")
    .select("id,external_company_id")
    .eq("id", connectionId)
    .eq("provider", "quickbooks")
    .eq("status", "connected")
    .single();
  if (connectionError || !connection) {
    return NextResponse.json({ error: "Claimed connection unavailable" }, { status: 409 });
  }

  try {
    const customers = await readQuickbooksRecords<QuickbooksCustomer>(
      connection.id, connection.external_company_id, "Customer"
    );
    const invoices = await readQuickbooksRecords<QuickbooksInvoice>(
      connection.id, connection.external_company_id, "Invoice"
    );
    if (!validSnapshot(customers, invoices)) {
      return NextResponse.json({ error: "Accounting snapshot requires review" }, { status: 422 });
    }
    const { error: importError } = await admin.rpc("import_quickbooks_snapshot", {
      target_connection_id: connection.id,
      customer_rows: customers,
      invoice_rows: invoices,
    });
    if (importError) {
      console.error("Background QuickBooks import failed:", importError.code);
      return NextResponse.json({ error: "Accounting reconciliation failed" }, { status: 422 });
    }
    // Enrollment is independent of the completed accounting import.
    // It never generates or sends customer messages.
    let casesEnrolled: number | null = null;
    let enrollmentStatus = "completed";

    try {
      const { data, error } = await admin.rpc(
        "enroll_overdue_collection_cases",
        { target_connection_id: connection.id }
      );

      if (error || typeof data !== "number") {
        enrollmentStatus = "failed";
        console.error("Automatic case enrollment failed:", error?.code);
      } else {
        casesEnrolled = data;
      }
    } catch {
      enrollmentStatus = "failed";
      console.error("Automatic case enrollment unavailable");
    }

    return NextResponse.json({
      status: "synchronized",
      customers_read: customers.length,
      invoices_read: invoices.length,
      enrollment_status: enrollmentStatus,
      cases_enrolled: casesEnrolled,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Background QuickBooks sync failed:",
      error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ error: "Accounting synchronization failed" }, { status: 502 });
  }
}

// Vercel Cron invokes GET with Authorization: Bearer CRON_SECRET.
// POST remains available for explicitly authorized operational testing.
export async function GET(request: NextRequest) {
  return handleSync(request);
}

export async function POST(request: NextRequest) {
  return handleSync(request);
}
