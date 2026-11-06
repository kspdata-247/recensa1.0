import { NextResponse } from "next/server";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import {
  readQuickbooksRecords,
  type QuickbooksCustomer,
  type QuickbooksInvoice,
} from "@/lib/accounting/quickbooks-read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

    return NextResponse.json(
      {
        connected: true,
        customers: customers.length,
        invoices: invoices.length,
        imported: false,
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
