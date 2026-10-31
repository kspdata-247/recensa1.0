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

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const { error: authError } = await supabase.auth.signInWithPassword({
  email: process.env.TEST_USER_A_EMAIL,
  password: process.env.TEST_USER_A_PASSWORD,
});
if (authError) throw authError;

const { data: membership, error: memberError } = await supabase
  .from("organization_members")
  .select("organization_id")
  .single();

if (memberError) throw memberError;

const orgId = membership.organization_id;
const prefix = `BOUND-${crypto.randomUUID().slice(0, 8)}`;

function row(suffix, overrides = {}) {
  return {
    customer_name: "Recensa Boundary Test",
    customer_email: "boundary-test@example.invalid",
    invoice_number: `${prefix}-${suffix}`,
    currency: "USD",
    total_amount: "100.00",
    outstanding_amount: "50.00",
    issue_date: "2026-10-01",
    due_date: "2026-10-15",
    ...overrides,
  };
}

async function testRejected(name, rows) {
  const { error } = await supabase.rpc("import_invoices", {
    target_organization_id: orgId,
    invoice_rows: rows,
  });

  if (!error) throw new Error(`FAIL: ${name} was accepted`);
  console.log(`PASS: ${name} rejected`);
}

const cases = [
  ["Negative amount", [row("NEG", { total_amount: "-1.00" })]],
  ["Outstanding exceeds total", [row("OVER", { outstanding_amount: "101.00" })]],
  ["More than two decimal places", [row("DEC", { total_amount: "100.001" })]],
  ["Invalid currency", [row("CUR", { currency: "US" })]],
  ["Invalid due date", [row("DATE", { due_date: "not-a-date" })]],
  ["Missing invoice number", [row("MISS", { invoice_number: "" })]],
  ["Empty batch", []],
  ["Malformed record", ["not an invoice"]],
];

for (const [name, rows] of cases) {
  await testRejected(name, rows);
}

const { data: leaked, error: lookupError } = await supabase
  .from("invoices")
  .select("id")
  .eq("organization_id", orgId)
  .like("invoice_number", `${prefix}%`);

if (lookupError) throw lookupError;
if (leaked.length) throw new Error("FAIL: Rejected records were saved");

console.log("\nALL IMPORT BOUNDARY TESTS PASSED");
