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

function reject(error, description) {
  if (!error) throw new Error(`FAIL: ${description} accepted`);
  console.log(`PASS: ${description} rejected`);
}

const a = makeClient();
const b = makeClient();

await login(a, process.env.TEST_USER_A_EMAIL, process.env.TEST_USER_A_PASSWORD);
await login(b, process.env.TEST_USER_B_EMAIL, process.env.TEST_USER_B_PASSWORD);

const { data: member, error: memberError } = await a
  .from("organization_members")
  .select("organization_id,role")
  .limit(1)
  .single();

if (memberError) throw memberError;
if (!["owner", "admin"].includes(member.role)) {
  throw new Error("User A must be owner or admin");
}

const orgId = member.organization_id;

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

if (existingCases.length) {
  throw new Error("DEMO-1001 already has a case. Aborting to avoid changes.");
}

let caseId;
let disputeId;

try {
  const { data, error } = await a.rpc("create_collection_case", {
    target_organization_id: orgId,
    target_invoice_id: invoice.id,
  });

  if (error) throw error;
  caseId = data;

  const { data: createdDisputeId, error: disputeError } = await a.rpc(
    "open_invoice_dispute",
    {
      target_organization_id: orgId,
      target_case_id: caseId,
      dispute_reason: "Customer disputes the invoice amount.",
    }
  );

  if (disputeError) throw disputeError;
  disputeId = createdDisputeId;

  console.log("PASS: Invoice dispute opened");

  const { data: caseRecord, error: caseError } = await a
    .from("collection_cases")
    .select("status,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (caseError) throw caseError;

  if (
    caseRecord.status !== "disputed" ||
    caseRecord.next_follow_up_at !== null
  ) {
    throw new Error("FAIL: Dispute did not suspend follow-ups");
  }

  console.log("PASS: Case marked disputed; follow-up schedule cleared");

  const { data: activities, error: activityError } = await a
    .from("collection_activities")
    .select("activity_type,content")
    .eq("case_id", caseId);

  if (activityError) throw activityError;

  if (
    activities.length !== 1 ||
    activities[0].activity_type !== "dispute_update"
  ) {
    throw new Error("FAIL: Dispute activity not recorded");
  }

  console.log("PASS: Dispute activity recorded");

  const { error: duplicateError } = await a.rpc("open_invoice_dispute", {
    target_organization_id: orgId,
    target_case_id: caseId,
    dispute_reason: "Duplicate dispute",
  });
  reject(duplicateError, "Duplicate dispute");

  const { error: emptyError } = await a.rpc("open_invoice_dispute", {
    target_organization_id: orgId,
    target_case_id: caseId,
    dispute_reason: "   ",
  });
  reject(emptyError, "Empty dispute reason");

  const { error: foreignError } = await b.rpc("open_invoice_dispute", {
    target_organization_id: orgId,
    target_case_id: caseId,
    dispute_reason: "Unauthorized dispute",
  });
  reject(foreignError, "Cross-company dispute");

  const { data: foreignDisputes, error: foreignReadError } = await b
    .from("invoice_disputes")
    .select("id")
    .eq("id", disputeId);

  if (foreignReadError) throw foreignReadError;
  if (foreignDisputes.length !== 0) {
    throw new Error("FAIL: Company B can read Company A dispute");
  }

  console.log("PASS: Cross-company dispute reads blocked");

  const { error: directWriteError } = await a
    .from("invoice_disputes")
    .insert({
      organization_id: orgId,
      case_id: caseId,
      reason: "Unauthorized direct insert",
    });

  reject(directWriteError, "Direct dispute insertion");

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
    throw new Error("FAIL: Dispute changed invoice balance");
  }

  console.log("PASS: Invoice balance unchanged");
  console.log("\nALL INVOICE DISPUTE TESTS PASSED");
} finally {
  console.log("\nRecords requiring controlled cleanup:");
  console.log(JSON.stringify({
    organizationId: orgId,
    invoiceId: invoice.id,
    caseId,
    disputeId,
  }, null, 2));
}
