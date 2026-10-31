import fs from "node:fs";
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

function client() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

const a = client();
const b = client();

for (const [supabase, email, password] of [
  [a, process.env.TEST_USER_A_EMAIL, process.env.TEST_USER_A_PASSWORD],
  [b, process.env.TEST_USER_B_EMAIL, process.env.TEST_USER_B_PASSWORD],
]) {
  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
}

const { data: customer, error: lookupError } = await a
  .from("customers")
  .select("id,organization_id")
  .limit(1)
  .single();

if (lookupError) throw lookupError;

const { data: ownCustomer, error: ownError } = await a
  .from("customers")
  .select("id")
  .eq("id", customer.id)
  .single();

if (ownError || !ownCustomer) {
  throw new Error("FAIL: Owner cannot access customer");
}
console.log("PASS: Company A can access its customer");

const { data: foreignCustomer, error: foreignError } = await b
  .from("customers")
  .select("id")
  .eq("id", customer.id)
  .maybeSingle();

if (foreignError) throw foreignError;
if (foreignCustomer) {
  throw new Error("FAIL: Company B accessed Company A customer");
}
console.log("PASS: Company B cannot access Company A customer");

const { data: foreignInvoices, error: invoiceError } = await b
  .from("invoices")
  .select("id")
  .eq("customer_id", customer.id);

if (invoiceError) throw invoiceError;
if (foreignInvoices.length !== 0) {
  throw new Error("FAIL: Company B accessed Company A invoices");
}
console.log("PASS: Company B cannot access Company A invoices");

console.log("\nALL CUSTOMER ACCESS TESTS PASSED");
