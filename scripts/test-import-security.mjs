import fs from "node:fs";
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function loadEnv(file) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
}

loadEnv(".env.local");
loadEnv(".env.security.local");

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!url || !key) throw new Error("Missing Supabase configuration");

async function login(email, password) {
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { error } = await client.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;

  const { data, error: membershipError } = await client
    .from("organization_members")
    .select("organization_id")
    .limit(1)
    .single();

  if (membershipError) throw membershipError;

  return { client, organizationId: data.organization_id };
}

const userA = await login(
  process.env.TEST_USER_A_EMAIL,
  process.env.TEST_USER_A_PASSWORD
);

const userB = await login(
  process.env.TEST_USER_B_EMAIL,
  process.env.TEST_USER_B_PASSWORD
);

if (userA.organizationId === userB.organizationId) {
  throw new Error("Test users must belong to different organizations");
}

const prefix = `SEC-${crypto.randomUUID().slice(0, 8)}`;

function invoice(number, overrides = {}) {
  return {
    customer_name: "Recensa Import Security Test",
    customer_email: "import-security@example.invalid",
    invoice_number: `${prefix}-${number}`,
    currency: "USD",
    total_amount: "100.00",
    outstanding_amount: "75.00",
    issue_date: "2026-10-01",
    due_date: "2026-10-15",
    ...overrides,
  };
}

async function importRows(client, organizationId, rows) {
  return client.rpc("import_invoices", {
    target_organization_id: organizationId,
    invoice_rows: rows,
  });
}

async function countInvoices(client, organizationId, numbers) {
  const { data, error } = await client
    .from("invoices")
    .select("id")
    .eq("organization_id", organizationId)
    .in("invoice_number", numbers);

  if (error) throw error;
  return data.length;
}

const createdNumbers = [
  `${prefix}-VALID`,
  `${prefix}-ROLLBACK`,
];

try {
  console.log("Testing cross-company import...");

  const crossTenant = await importRows(
    userA.client,
    userB.organizationId,
    [invoice("CROSS")]
  );

  if (!crossTenant.error) {
    throw new Error("FAIL: Cross-company import was accepted");
  }

  console.log("PASS: Cross-company import rejected");

  console.log("Testing valid import...");

  const valid = await importRows(
    userA.client,
    userA.organizationId,
    [invoice("VALID")]
  );

  if (valid.error || valid.data !== 1) {
    throw new Error(`FAIL: Valid import: ${valid.error?.message}`);
  }

  console.log("PASS: Valid import succeeded");

  console.log("Testing duplicate rejection...");

  const duplicate = await importRows(
    userA.client,
    userA.organizationId,
    [invoice("VALID")]
  );

  if (!duplicate.error) {
    throw new Error("FAIL: Duplicate invoice was accepted");
  }

  console.log("PASS: Duplicate invoice rejected");

  console.log("Testing transaction rollback...");

  const rollback = await importRows(
    userA.client,
    userA.organizationId,
    [invoice("ROLLBACK"), invoice("VALID")]
  );

  if (!rollback.error) {
    throw new Error("FAIL: Batch containing duplicate was accepted");
  }

  const remaining = await countInvoices(
    userA.client,
    userA.organizationId,
    [`${prefix}-ROLLBACK`]
  );

  if (remaining !== 0) {
    throw new Error("FAIL: Partial import was committed");
  }

  console.log("PASS: Failed batch rolled back completely");

  const foreignCount = await countInvoices(
    userB.client,
    userB.organizationId,
    [`${prefix}-CROSS`]
  );

  if (foreignCount !== 0) {
    throw new Error("FAIL: Cross-company invoice was created");
  }

  console.log("PASS: No unauthorized invoice created");
  console.log("\nALL IMPORT SECURITY TESTS PASSED");
} finally {
  const { error: invoiceCleanupError } = await userA.client
    .from("invoices")
    .delete()
    .eq("organization_id", userA.organizationId)
    .in("invoice_number", createdNumbers);

  if (invoiceCleanupError) {
    console.error("Invoice cleanup error:", invoiceCleanupError.message);
  }

  const { error: customerCleanupError } = await userA.client
    .from("customers")
    .delete()
    .eq("organization_id", userA.organizationId)
    .eq("email", "import-security@example.invalid");

  if (customerCleanupError) {
    console.error("Customer cleanup error:", customerCleanupError.message);
  }

  console.log("Test cleanup finished");
}
