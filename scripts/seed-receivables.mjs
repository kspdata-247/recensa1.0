import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  }
);

function check(result, action) {
  if (result.error) {
    throw new Error(`${action}: ${result.error.message}`);
  }
  return result.data;
}

const email = process.env.TEST_USER_A_EMAIL;
const password = process.env.TEST_USER_A_PASSWORD;

assert.ok(email && password, "Missing test credentials");

check(
  await db.auth.signInWithPassword({ email, password }),
  "Authentication"
);

const memberships = check(
  await db.from("organization_members")
    .select("organization_id")
    .limit(2),
  "Organization lookup"
);

assert.equal(memberships.length, 1);

const organizationId = memberships[0].organization_id;

const today = new Date();
const dateOffset = (days) => {
  const date = new Date(today);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const customers = [
  {
    external_id: "recensa-demo-customer-1",
    name: "Northstar Consulting",
    email: "billing@example.invalid",
  },
  {
    external_id: "recensa-demo-customer-2",
    name: "Harbor Design Studio",
    email: "accounts@example.invalid",
  },
  {
    external_id: "recensa-demo-customer-3",
    name: "Summit Logistics",
    email: "finance@example.invalid",
  },
];

const customerIds = [];

for (const customer of customers) {
  const existing = check(
    await db.from("customers")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("external_id", customer.external_id)
      .maybeSingle(),
    "Customer lookup"
  );

  if (existing) {
    customerIds.push(existing.id);
    continue;
  }

  const inserted = check(
    await db.from("customers")
      .insert({ ...customer, organization_id: organizationId })
      .select("id")
      .single(),
    "Customer insert"
  );

  customerIds.push(inserted.id);
}

const invoices = [
  {
    customer: 0,
    invoice_number: "DEMO-1001",
    currency: "USD",
    total_amount: 4500,
    outstanding_amount: 4500,
    due_date: dateOffset(-42),
  },
  {
    customer: 1,
    invoice_number: "DEMO-1002",
    currency: "USD",
    total_amount: 2800,
    outstanding_amount: 1200,
    due_date: dateOffset(-18),
  },
  {
    customer: 2,
    invoice_number: "DEMO-1003",
    currency: "USD",
    total_amount: 6200,
    outstanding_amount: 6200,
    due_date: dateOffset(12),
  },
  {
    customer: 0,
    invoice_number: "DEMO-1004",
    currency: "EUR",
    total_amount: 1900,
    outstanding_amount: 1900,
    due_date: dateOffset(-7),
  },
  {
    customer: 1,
    invoice_number: "DEMO-1005",
    currency: "EUR",
    total_amount: 3500,
    outstanding_amount: 3500,
    due_date: dateOffset(25),
  },
];

let insertedCount = 0;
let skippedCount = 0;

for (const invoice of invoices) {
  const externalId = `recensa-${invoice.invoice_number}`;

  const existing = check(
    await db.from("invoices")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("external_id", externalId)
      .maybeSingle(),
    "Invoice lookup"
  );

  if (existing) {
    skippedCount++;
    continue;
  }

  const { customer, ...values } = invoice;

  check(
    await db.from("invoices").insert({
      ...values,
      organization_id: organizationId,
      customer_id: customerIds[customer],
      external_id: externalId,
      status: "open",
    }),
    "Invoice insert"
  );

  insertedCount++;
}

console.log("Demo organization:", organizationId);
console.log("Customers:", customerIds.length);
console.log("Invoices inserted:", insertedCount);
console.log("Invoices already present:", skippedCount);
console.log("Sample data ready.");
