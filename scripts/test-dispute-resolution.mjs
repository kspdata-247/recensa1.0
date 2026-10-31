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

function assertRejected(error, description) {
  if (!error) {
    throw new Error(`FAIL: ${description} was accepted`);
  }
  console.log(`PASS: ${description} rejected`);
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

const { data: membership, error: membershipError } = await a
  .from("organization_members")
  .select("organization_id,role")
  .limit(1)
  .single();

if (membershipError) throw membershipError;

if (!["owner", "admin"].includes(membership.role)) {
  throw new Error("Test User A must be owner or admin");
}

const orgId = membership.organization_id;

const { data: invoice, error: invoiceError } = await a
  .from("invoices")
  .select("id,invoice_number,outstanding_amount")
  .eq("organization_id", orgId)
  .eq("invoice_number", "DEMO-1001")
  .single();

if (invoiceError) throw invoiceError;

const { data: existingCases, error: existingError } = await a
  .from("collection_cases")
  .select("id")
  .eq("organization_id", orgId)
  .eq("invoice_id", invoice.id);

if (existingError) throw existingError;

if (existingCases.length !== 0) {
  throw new Error(
    "DEMO-1001 already has a collection case. Test aborted."
  );
}

let caseId;
let disputeId;

try {
  const { data: createdCaseId, error: caseError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: orgId,
      target_invoice_id: invoice.id,
    }
  );

  if (caseError) throw caseError;
  caseId = createdCaseId;

  const { data: createdDisputeId, error: disputeError } = await a.rpc(
    "open_invoice_dispute",
    {
      target_organization_id: orgId,
      target_case_id: caseId,
      dispute_reason: "Customer questions the billed amount.",
    }
  );

  if (disputeError) throw disputeError;
  disputeId = createdDisputeId;

  const { data: disputedCase, error: disputedCaseError } = await a
    .from("collection_cases")
    .select("status,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (disputedCaseError) throw disputedCaseError;

  if (
    disputedCase.status !== "disputed" ||
    disputedCase.next_follow_up_at !== null
  ) {
    throw new Error("FAIL: Dispute did not suspend follow-ups");
  }

  console.log("PASS: Dispute suspends collection follow-ups");

  const { error: blockedContactError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgId,
      target_case_id: caseId,
      target_activity_type: "manual_contact",
      activity_content: "Should be blocked while disputed",
    }
  );

  assertRejected(blockedContactError, "Manual contact while disputed");

  const { error: noteError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgId,
      target_case_id: caseId,
      target_activity_type: "internal_note",
      activity_content: "Reviewing supporting invoice documentation.",
    }
  );

  if (noteError) throw noteError;

  console.log("PASS: Internal notes remain available during disputes");

  const { error: crossCompanyError } = await b.rpc(
    "resolve_invoice_dispute",
    {
      target_organization_id: orgId,
      target_dispute_id: disputeId,
      resolution_status: "resolved",
      resolution_explanation: "Unauthorized resolution",
    }
  );

  assertRejected(crossCompanyError, "Cross-company dispute resolution");

  const { data: resolvedCaseId, error: resolutionError } = await a.rpc(
    "resolve_invoice_dispute",
    {
      target_organization_id: orgId,
      target_dispute_id: disputeId,
      resolution_status: "resolved",
      resolution_explanation: "Invoice documentation reviewed and agreed.",
    }
  );

  if (resolutionError) throw resolutionError;

  if (resolvedCaseId !== caseId) {
    throw new Error("FAIL: Resolution returned the wrong case");
  }

  console.log("PASS: Authorized dispute resolution completed");

  const { data: resolvedCase, error: resolvedCaseError } = await a
    .from("collection_cases")
    .select("status,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (resolvedCaseError) throw resolvedCaseError;

  if (
    resolvedCase.status !== "follow_up_due" ||
    resolvedCase.next_follow_up_at !== null
  ) {
    throw new Error("FAIL: Case did not return to follow-up queue");
  }

  console.log("PASS: Case returned to follow_up_due");

  const { data: dispute, error: disputeReadError } = await a
    .from("invoice_disputes")
    .select("status,resolution_notes,resolved_at")
    .eq("id", disputeId)
    .single();

  if (disputeReadError) throw disputeReadError;

  if (
    dispute.status !== "resolved" ||
    dispute.resolution_notes !==
      "Invoice documentation reviewed and agreed." ||
    !dispute.resolved_at
  ) {
    throw new Error("FAIL: Dispute resolution details incorrect");
  }

  console.log("PASS: Resolution details and timestamp saved");

  const { data: activities, error: activitiesError } = await a
    .from("collection_activities")
    .select("activity_type,content")
    .eq("case_id", caseId);

  if (activitiesError) throw activitiesError;

  const disputeActivities = activities.filter(
    (activity) => activity.activity_type === "dispute_update"
  );

  if (
    activities.length !== 3 ||
    disputeActivities.length !== 2
  ) {
    throw new Error("FAIL: Activity timeline incomplete");
  }

  console.log("PASS: Complete dispute activity timeline recorded");

  const { error: duplicateError } = await a.rpc(
    "resolve_invoice_dispute",
    {
      target_organization_id: orgId,
      target_dispute_id: disputeId,
      resolution_status: "resolved",
      resolution_explanation: "Second resolution attempt",
    }
  );

  assertRejected(duplicateError, "Duplicate dispute resolution");

  const { error: resumedContactError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgId,
      target_case_id: caseId,
      target_activity_type: "manual_contact",
      activity_content: "Manual contact after dispute resolution.",
    }
  );

  if (resumedContactError) throw resumedContactError;

  console.log("PASS: Manual contact permitted after resolution");

  const { data: afterInvoice, error: afterInvoiceError } = await a
    .from("invoices")
    .select("outstanding_amount")
    .eq("id", invoice.id)
    .single();

  if (afterInvoiceError) throw afterInvoiceError;

  if (
    String(afterInvoice.outstanding_amount) !==
    String(invoice.outstanding_amount)
  ) {
    throw new Error("FAIL: Resolution changed invoice balance");
  }

  console.log("PASS: Invoice balance unchanged");

  console.log("\nALL DISPUTE RESOLUTION TESTS PASSED");
} finally {
  console.log("\nRecords requiring controlled cleanup:");
  console.log(JSON.stringify({
    organizationId: orgId,
    invoiceId: invoice.id,
    caseId,
    disputeId,
  }, null, 2));
}
