import type { SupabaseClient } from "@supabase/supabase-js";

const PAGE_SIZE = 500;

export async function loadOutstandingInvoices(
  supabase: SupabaseClient,
  organizationId: string
) {
  const invoices: Array<{
    id: string;
    invoice_number: string;
    currency: string;
    total_amount: number;
    outstanding_amount: number;
    due_date: string;
    status: string;
    customer_id: string;
    customers: {
      name: string;
      email: string | null;
    } | null;
  }> = [];

  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from("invoices")
      .select(`
        id,
        invoice_number,
        currency,
        total_amount,
        outstanding_amount,
        due_date,
        status,
        customer_id,
        customers(name, email)
      `)
      .eq("organization_id", organizationId)
      .neq("status", "void")
      .gt("outstanding_amount", 0)
      .order("due_date", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      throw new Error("Unable to load outstanding invoices.");
    }

    const page = (data ?? []).map((invoice) => ({
      ...invoice,
      customers: Array.isArray(invoice.customers)
        ? invoice.customers[0] ?? null
        : invoice.customers ?? null,
    }));

    invoices.push(...page);

    if (page.length < PAGE_SIZE) {
      break;
    }

    offset += PAGE_SIZE;
  }

  return invoices;
}
