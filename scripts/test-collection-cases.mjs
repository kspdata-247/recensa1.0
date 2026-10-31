import fs from "node:fs";
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function loadEnv(file) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
}

loadEnv(".env.local");
loadEnv(".env.security.local");

function makeClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

async function login(client, email, password) {
  const { error } = await client.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
}

async function membership(client) {
  const { data, error } = await client
    .from("organization_members")
    .select("organization_id,role")
    .limit(1)
    .single();

  if (error) throw error;
  return data;
}

function dateOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function expectRejected(error, name) {
  if (!error) throw new Error(`FAIL: ${name} was accepted`);
  console.log(`PASS: ${name} rejected`);
}

const a = makeClient();
const b = makeClient();

await login(
  a,
  process.env.TEST_USER_A_EMAIL,
  process.env.TEST_USER_A_PASSWORD
);

await login(
  b,
  process.env.TEST_USER_B_EMAIL,
  process.env.TEST_USER_B_PASSWORD
);

const orgA = await membership(a);
const orgB = await membership(b);

if (!["owner", "admin"].includes(orgA.role)) {
  throw new Error("Test User A must be an owner or admin");
}

if (orgA.organization_id === orgB.organization_id) {
  throw new Error("Test accounts must belong to separate organizations");
}

const prefix = `CASE-${crypto.randomUUID().slice(0, 8)}`;

let customerId;
let overdueInvoiceId;
let futureInvoiceId;
let caseId;

try {
  const { data: customer, error: customerError } = await a
    .from("customers")
    .insert({
      organization_id: orgA.organization_id,
      name: "Collection Security Test",
      email: `${prefix.toLowerCase()}@example.invalid`,
    })
    .select("id")
    .single();

  if (customerError) throw customerError;
  customerId = customer.id;

  const { data: invoices, error: invoiceError } = await a
    .from("invoices")
    .insert([
      {
        organization_id: orgA.organization_id,
        customer_id: customerId,
        invoice_number: `${prefix}-OVERDUE`,
        currency: "USD",
        total_amount: "100.00",
        outstanding_amount: "100.00",
        issue_date: dateOffset(-40),
        due_date: dateOffset(-10),
        status: "open",
      },
      {
        organization_id: orgA.organization_id,
        customer_id: customerId,
        invoice_number: `${prefix}-FUTURE`,
        currency: "USD",
        total_amount: "200.00",
        outstanding_amount: "200.00",
        issue_date: dateOffset(-5),
        due_date: dateOffset(10),
        status: "open",
      },
    ])
    .select("id,invoice_number");

  if (invoiceError) throw invoiceError;

  overdueInvoiceId = invoices.find(
    (i) => i.invoice_number.endsWith("-OVERDUE")
  )?.id;

  futureInvoiceId = invoices.find(
    (i) => i.invoice_number.endsWith("-FUTURE")
  )?.id;

  if (!overdueInvoiceId || !futureInvoiceId) {
    throw new Error("Test invoices were not created");
  }

  console.log("Testing valid case creation...");

  const { data: createdCaseId, error: createError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: orgA.organization_id,
      target_invoice_id: overdueInvoiceId,
    }
  );

  if (createError || !createdCaseId) {
    throw createError ?? new Error("Case creation returned no ID");
  }

  caseId = createdCaseId;
  console.log("PASS: Authorized overdue case created");

  const { error: duplicateError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: orgA.organization_id,
      target_invoice_id: overdueInvoiceId,
    }
  );
  expectRejected(duplicateError, "Duplicate case");

  const { error: futureError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: orgA.organization_id,
      target_invoice_id: futureInvoiceId,
    }
  );
  expectRejected(futureError, "Future-due invoice");

  const { error: crossCompanyError } = await b.rpc(
    "create_collection_case",
    {
      target_organization_id: orgA.organization_id,
      target_invoice_id: overdueInvoiceId,
    }
  );
  expectRejected(crossCompanyError, "Cross-company case creation");

  const { data: foreignCases, error: foreignReadError } = await b
    .from("collection_cases")
    .select("id")
    .eq("id", caseId);

  if (foreignReadError) throw foreignReadError;
  if (foreignCases.length !== 0) {
    throw new Error("FAIL: Company B can read Company A case");
  }
  console.log("PASS: Cross-company case reads blocked");

  const { error: directWriteError } = await a
    .from("collection_cases")
    .insert({
      organization_id: orgA.organization_id,
      invoice_id: futureInvoiceId,
    });

  expectRejected(directWriteError, "Direct case insertion");

  const { error: activityWriteError } = await a
    .from("collection_activities")
    .insert({
      organization_id: orgA.organization_id,
      case_id: caseId,
      activity_type: "internal_note",
      content: "Unauthorized direct write test",
    });

  expectRejected(activityWriteError, "Direct activity insertion");

  console.log("\nALL COLLECTION CASE TESTS PASSED");
} finally {
  // The current schema deliberately grants no direct case deletion.
  // Test cleanup must therefore be performed using a controlled
  // administrative procedure, not by weakening RLS or grants.
  console.log("\nCreated test identifiers:");
  console.log(JSON.stringify({
    customerId,
    overdueInvoiceId,
    futureInvoiceId,
    caseId,
  }, null, 2));
  console.log("Test records retained pending controlled cleanup.");
}
