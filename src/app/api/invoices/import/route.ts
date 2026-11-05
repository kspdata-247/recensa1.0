import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { parseInvoiceCsv } from "@/lib/import/parse-invoices";


const MAX_CSV_BYTES = 2 * 1024 * 1024;

export async function POST(request: Request) {
  try {
    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: "Please sign in to import invoices." },
        { status: 401 }
      );
    }

    const { data: memberships, error: membershipError } = await supabase
      .from("organization_members")
      .select("organization_id,role")
      .eq("user_id", user.id)
      .limit(2);

    if (
      membershipError ||
      memberships?.length !== 1 ||
      !["owner", "admin"].includes(memberships[0].role)
    ) {
      return NextResponse.json(
        { error: "Invoice import requires owner or admin access to one company." },
        { status: 403 }
      );
    }

    const membership = memberships[0];

    const contentLength = Number(request.headers.get("content-length"));

    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_CSV_BYTES + 1024
    ) {
      return NextResponse.json(
        { error: "CSV file exceeds the 2 MB limit." },
        { status: 413 }
      );
    }

    const body = await request.text();

    if (new TextEncoder().encode(body).byteLength > MAX_CSV_BYTES) {
      return NextResponse.json(
        { error: "CSV file exceeds the 2 MB limit." },
        { status: 413 }
      );
    }

    const parsed = parseInvoiceCsv(body);

    if (parsed.errors.length > 0) {
      return NextResponse.json(
        { error: "CSV validation failed.", details: parsed.errors.slice(0, 50) },
        { status: 400 }
      );
    }

    if (parsed.invoices.length === 0 || parsed.invoices.length > 500) {
      return NextResponse.json(
        { error: "Import must contain between 1 and 500 invoices." },
        { status: 400 }
      );
    }

    const invoiceNumbers = parsed.invoices.map(
      (invoice) => invoice.invoice_number
    );

    const { data: existing, error: lookupError } = await supabase
      .from("invoices")
      .select("invoice_number")
      .eq("organization_id", membership.organization_id)
      .in("invoice_number", invoiceNumbers);

    if (lookupError) {
      return NextResponse.json(
        { error: "Unable to check existing invoices." },
        { status: 500 }
      );
    }

    if (existing && existing.length > 0) {
      return NextResponse.json(
        {
          error: "Some invoices already exist.",
          duplicates: existing.map((invoice) => invoice.invoice_number),
        },
        { status: 409 }
      );
    }

    const rows = parsed.invoices.map((invoice) => ({
      customer_name: invoice.customer_name,
      contact_name: invoice.contact_name,
      customer_email: invoice.customer_email,
      invoice_number: invoice.invoice_number,
      currency: invoice.currency,
      total_amount: invoice.total_amount,
      outstanding_amount: invoice.outstanding_amount,
      issue_date: invoice.issue_date,
      due_date: invoice.due_date,
    }));

    const { data: importedCount, error: importError } = await supabase.rpc(
      "import_invoices",
      {
        target_organization_id: membership.organization_id,
        invoice_rows: rows,
      }
    );

    if (importError) {
      console.error("Invoice import failed:", {
        code: importError.code,
        message: importError.message,
        details: importError.details,
        hint: importError.hint,
      });

      return NextResponse.json(
        { error: "Import failed. No invoices were saved. Check for duplicates or invalid data." },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      imported: importedCount,
    });
  } catch {
    return NextResponse.json(
      { error: "Unable to process the CSV file." },
      { status: 500 }
    );
  }
}
