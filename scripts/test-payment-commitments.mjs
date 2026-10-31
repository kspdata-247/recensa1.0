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

async function login(supabase, email, password) {
  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
}

function assertRejected(error, name) {
  if (!error) throw new Error(`FAIL: ${name} was accepted`);
  console.log(`PASS: ${name} rejected`);
}

function futureDate(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const a = client();
const b = client();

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

const { data: membership, error: memberError } = await a
  .from("organization_members")
  .select("organization_id,role")
  .limit(1)
  .single();

if (memberError) throw memberError;

if (!["owner", "admin"].includes(membership.role)) {
  throw new Error("Test User A must be owner or admin");
}

const organizationId = membership.organization_id;

const { data: invoices, error: invoiceError } = await a
  .from("invoices")
  .select("id,invoice_number,currency,outstanding_amount,due_date,status")
  .eq("organization_id", organizationId)
  .eq("status", "open")
  .gt("outstanding_amount", 0)
  .lt("due_date", futureDate(0));

if (invoiceError) throw invoiceError;

const invoice = invoices.find(
  (item) => item.invoice_number === "DEMO-1001"
);

if (!invoice) {
  throw new Error("Expected overdue DEMO-1001 invoice not found");
}

const { data: existingCases, error: existingError } = await a
  .from("collection_cases")
  .select("id")
  .eq("organization_id", organizationId)
  .eq("invoice_id", invoice.id);

if (existingError) throw existingError;

if (existingCases.length !== 0) {
  throw new Error(
    "DEMO-1001 already has a collection case. Test aborted to avoid modifying it."
  );
}

let caseId;
let commitmentId;

try {
  const { data: createdCaseId, error: caseError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: organizationId,
      target_invoice_id: invoice.id,
    }
  );

  if (caseError) throw caseError;
  caseId = createdCaseId;

  const args = {
    target_organization_id: organizationId,
    target_case_id: caseId,
    promised_amount: "100.00",
    promised_currency: invoice.currency,
    target_promised_date: futureDate(7),
    commitment_notes: "Security test commitment",
  };

  const { data: createdCommitmentId, error: commitmentError } =
    await a.rpc("record_payment_commitment", args);

  if (commitmentError) throw commitmentError;
  commitmentId = createdCommitmentId;

  console.log("PASS: Partial payment commitment recorded");

  const { data: caseRecord, error: caseReadError } = await a
    .from("collection_cases")
    .select("status,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (caseReadError) throw caseReadError;

  if (
    caseRecord.status !== "payment_promised" ||
    caseRecord.next_follow_up_at !== null
  ) {
    throw new Error("FAIL: Case status was not updated correctly");
  }

  console.log("PASS: Case status changed to payment_promised");

  const { data: activities, error: activityError } = await a
    .from("collection_activities")
    .select("activity_type,content")
    .eq("case_id", caseId);

  if (activityError) throw activityError;

  if (
    activities.length !== 1 ||
    activities[0].activity_type !== "payment_update"
  ) {
    throw new Error("FAIL: Payment activity timeline incorrect");
  }

  console.log("PASS: Payment commitment activity recorded");

  const { error: duplicateError } = await a.rpc(
    "record_payment_commitment",
    args
  );
  assertRejected(duplicateError, "Duplicate pending commitment");

  const { error: excessError } = await a.rpc(
    "record_payment_commitment",
    {
      ...args,
      promised_amount: "999999999999.00",
    }
  );
  assertRejected(excessError, "Excessive payment amount");

  const { error: currencyError } = await a.rpc(
    "record_payment_commitment",
    {
      ...args,
      promised_currency: "EUR",
    }
  );
  assertRejected(currencyError, "Incorrect currency");

  const { error: precisionError } = await a.rpc(
    "record_payment_commitment",
    {
      ...args,
      promised_amount: "10.001",
    }
  );
  assertRejected(precisionError, "Excess decimal precision");

  const { error: pastDateError } = await a.rpc(
    "record_payment_commitment",
    {
      ...args,
      target_promised_date: "2020-01-01",
    }
  );
  assertRejected(pastDateError, "Past promise date");

  const { error: crossCompanyError } = await b.rpc(
    "record_payment_commitment",
    args
  );
  assertRejected(crossCompanyError, "Cross-company commitment");

  const { data: foreignCommitments, error: foreignReadError } = await b
    .from("payment_commitments")
    .select("id")
    .eq("id", commitmentId);

  if (foreignReadError) throw foreignReadError;

  if (foreignCommitments.length !== 0) {
    throw new Error("FAIL: Company B can read Company A commitment");
  }

  console.log("PASS: Cross-company commitment reads blocked");

  const { error: directWriteError } = await a
    .from("payment_commitments")
    .insert({
      organization_id: organizationId,
      case_id: caseId,
      amount: "50.00",
      currency: invoice.currency,
      promised_date: futureDate(10),
    });

  assertRejected(directWriteError, "Direct commitment insertion");

  console.log("\nALL PAYMENT COMMITMENT TESTS PASSED");
} finally {
  console.log("\nRecords requiring controlled cleanup:");
  console.log(
    JSON.stringify(
      {
        organizationId,
        invoiceId: invoice.id,
        caseId,
        commitmentId,
      },
      null,
      2
    )
  );
}
