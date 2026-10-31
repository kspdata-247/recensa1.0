import fs from "node:fs";
import { createClient } from "@supabase/supabase-js";

function loadEnv(path) {
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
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

async function login(c, email, password) {
  const { error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

function check(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`PASS: ${message}`);
}

const a = client();
const b = client();

await login(a, process.env.TEST_USER_A_EMAIL, process.env.TEST_USER_A_PASSWORD);
await login(b, process.env.TEST_USER_B_EMAIL, process.env.TEST_USER_B_PASSWORD);

const { data: membership, error: membershipError } = await a
  .from("organization_members")
  .select("organization_id,role")
  .limit(1)
  .single();

if (membershipError) throw membershipError;
check(["owner", "admin"].includes(membership.role), "Operator authorized");

const orgId = membership.organization_id;

const { data: invoice, error: invoiceError } = await a
  .from("invoices")
  .select("id,invoice_number,currency,outstanding_amount")
  .eq("organization_id", orgId)
  .eq("invoice_number", "DEMO-1001")
  .single();

if (invoiceError) throw invoiceError;

const originalBalance = String(invoice.outstanding_amount);

const { data: existingCases, error: existingError } = await a
  .from("collection_cases")
  .select("id")
  .eq("organization_id", orgId)
  .eq("invoice_id", invoice.id);

if (existingError) throw existingError;

check(existingCases.length === 0, "No existing collection case");

let caseId;
const commitmentIds = [];

try {
  const { data, error } = await a.rpc("create_collection_case", {
    target_organization_id: orgId,
    target_invoice_id: invoice.id,
  });

  if (error) throw error;
  caseId = data;

  const outcomes = ["fulfilled", "missed", "cancelled"];

  for (const outcome of outcomes) {
    const promisedDate = new Date();
    promisedDate.setUTCDate(promisedDate.getUTCDate() + 7);
    const dateString = promisedDate.toISOString().slice(0, 10);

    const { data: commitmentId, error: createError } = await a.rpc(
      "record_payment_commitment",
      {
        target_organization_id: orgId,
        target_case_id: caseId,
        promised_amount: "100.00",
        promised_currency: invoice.currency,
        target_promised_date: dateString,
        commitment_notes: `Lifecycle test: ${outcome}`,
      }
    );

    if (createError) throw createError;
    commitmentIds.push(commitmentId);

    const { data: promisedCase, error: promisedError } = await a
      .from("collection_cases")
      .select("status,next_follow_up_at")
      .eq("id", caseId)
      .single();

    if (promisedError) throw promisedError;

    check(
      promisedCase.status === "payment_promised" &&
      promisedCase.next_follow_up_at === null,
      `${outcome}: commitment suspends follow-ups`
    );

    const { error: crossOrgError } = await b.rpc(
      "update_payment_commitment",
      {
        target_organization_id: orgId,
        target_commitment_id: commitmentId,
        target_status: outcome,
        outcome_notes: "Unauthorized update",
      }
    );

    check(!!crossOrgError, `${outcome}: cross-company update rejected`);

    const { error: emptyNotesError } = await a.rpc(
      "update_payment_commitment",
      {
        target_organization_id: orgId,
        target_commitment_id: commitmentId,
        target_status: outcome,
        outcome_notes: "   ",
      }
    );

    check(!!emptyNotesError, `${outcome}: empty explanation rejected`);

    const { data: updatedCaseId, error: updateError } = await a.rpc(
      "update_payment_commitment",
      {
        target_organization_id: orgId,
        target_commitment_id: commitmentId,
        target_status: outcome,
        outcome_notes: `Verified test outcome: ${outcome}`,
      }
    );

    if (updateError) throw updateError;

    check(updatedCaseId === caseId, `${outcome}: outcome recorded`);

    const { data: commitment, error: readError } = await a
      .from("payment_commitments")
      .select("status,notes")
      .eq("id", commitmentId)
      .single();

    if (readError) throw readError;

    check(
      commitment.status === outcome &&
      commitment.notes.includes(`Outcome: Verified test outcome: ${outcome}`),
      `${outcome}: status and explanation saved`
    );

    const { data: updatedCase, error: caseReadError } = await a
      .from("collection_cases")
      .select("status,next_follow_up_at")
      .eq("id", caseId)
      .single();

    if (caseReadError) throw caseReadError;

    check(
      updatedCase.status === "follow_up_due" &&
      updatedCase.next_follow_up_at === null,
      `${outcome}: case returned to follow-up queue`
    );

    const { error: duplicateError } = await a.rpc(
      "update_payment_commitment",
      {
        target_organization_id: orgId,
        target_commitment_id: commitmentId,
        target_status: outcome,
        outcome_notes: "Duplicate update",
      }
    );

    check(!!duplicateError, `${outcome}: duplicate outcome rejected`);
  }

  const { data: activities, error: activitiesError } = await a
    .from("collection_activities")
    .select("activity_type,content")
    .eq("case_id", caseId);

  if (activitiesError) throw activitiesError;

  check(
    activities.length === 6 &&
    activities.every((item) => item.activity_type === "payment_update"),
    "All six payment activities recorded"
  );

  const { data: finalInvoice, error: finalInvoiceError } = await a
    .from("invoices")
    .select("outstanding_amount")
    .eq("id", invoice.id)
    .single();

  if (finalInvoiceError) throw finalInvoiceError;

  check(
    String(finalInvoice.outstanding_amount) === originalBalance,
    "Invoice balance unchanged"
  );

  console.log("\nALL PAYMENT LIFECYCLE TESTS PASSED");
} finally {
  console.log("\nRecords requiring controlled cleanup:");
  console.log(JSON.stringify({
    organizationId: orgId,
    invoiceId: invoice.id,
    caseId,
    commitmentIds,
  }, null, 2));
}
