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

function client() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

async function login(supabase, email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;
  return data.user.id;
}

async function getOrganization(supabase) {
  const { data, error } = await supabase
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

function assertRejected(error, description) {
  if (!error) throw new Error(`FAIL: ${description} accepted`);
  console.log(`PASS: ${description} rejected`);
}

const a = client();
const b = client();

const userAId = await login(
  a,
  process.env.TEST_USER_A_EMAIL,
  process.env.TEST_USER_A_PASSWORD
);

await login(
  b,
  process.env.TEST_USER_B_EMAIL,
  process.env.TEST_USER_B_PASSWORD
);

const orgA = await getOrganization(a);
const orgB = await getOrganization(b);

if (!["owner", "admin"].includes(orgA.role)) {
  throw new Error("Test User A must be owner or admin");
}

if (orgA.organization_id === orgB.organization_id) {
  throw new Error("Test users must belong to separate organizations");
}

const prefix = `ACT-${crypto.randomUUID().slice(0, 8)}`;

let customerId;
let invoiceId;
let caseId;

try {
  const { data: customer, error: customerError } = await a
    .from("customers")
    .insert({
      organization_id: orgA.organization_id,
      name: "Collection Activity Test",
      email: `${prefix.toLowerCase()}@example.invalid`,
    })
    .select("id")
    .single();

  if (customerError) throw customerError;
  customerId = customer.id;

  const { data: invoice, error: invoiceError } = await a
    .from("invoices")
    .insert({
      organization_id: orgA.organization_id,
      customer_id: customerId,
      invoice_number: `${prefix}-001`,
      currency: "USD",
      total_amount: "100.00",
      outstanding_amount: "100.00",
      issue_date: dateOffset(-40),
      due_date: dateOffset(-10),
      status: "open",
    })
    .select("id")
    .single();

  if (invoiceError) throw invoiceError;
  invoiceId = invoice.id;

  const { data: createdCase, error: caseError } = await a.rpc(
    "create_collection_case",
    {
      target_organization_id: orgA.organization_id,
      target_invoice_id: invoiceId,
    }
  );

  if (caseError) throw caseError;
  caseId = createdCase;

  // Schedule an appointment before recording any activity.
  const scheduledAt = new Date(
    Date.now() + 7 * 24 * 60 * 60 * 1000
  ).toISOString();

  const { error: scheduleError } = await a.rpc(
    "schedule_collection_follow_up",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_follow_up_at: scheduledAt,
    }
  );

  if (scheduleError) throw scheduleError;

  const { data: scheduledCase, error: scheduledReadError } = await a
    .from("collection_cases")
    .select("next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (scheduledReadError) throw scheduledReadError;

  if (
    !scheduledCase.next_follow_up_at ||
    new Date(scheduledCase.next_follow_up_at).getTime() !==
      new Date(scheduledAt).getTime()
  ) {
    throw new Error("FAIL: Scheduled follow-up was not saved");
  }

  console.log("PASS: Follow-up scheduled before activity");

  const { data: noteId, error: noteError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_activity_type: "internal_note",
      activity_content: "Customer account reviewed.",
    }
  );

  if (noteError || !noteId) {
    throw noteError ?? new Error("Internal note returned no ID");
  }

  const { data: note, error: noteReadError } = await a
    .from("collection_activities")
    .select("created_by,activity_type")
    .eq("id", noteId)
    .single();

  if (noteReadError) throw noteReadError;

  if (
    note.created_by !== userAId ||
    note.activity_type !== "internal_note"
  ) {
    throw new Error("FAIL: Internal note attribution incorrect");
  }

  console.log("PASS: Internal note recorded with correct user");

  const { data: beforeContact, error: beforeError } = await a
    .from("collection_cases")
    .select("last_contact_at")
    .eq("id", caseId)
    .single();

  if (beforeError) throw beforeError;

  if (beforeContact.last_contact_at !== null) {
    throw new Error("FAIL: Internal note changed contact timestamp");
  }

  console.log("PASS: Internal note does not count as contact");

  const { data: afterNoteSchedule, error: noteScheduleError } = await a
    .from("collection_cases")
    .select("next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (noteScheduleError) throw noteScheduleError;

  if (
    !afterNoteSchedule.next_follow_up_at ||
    new Date(afterNoteSchedule.next_follow_up_at).getTime() !==
      new Date(scheduledAt).getTime()
  ) {
    throw new Error("FAIL: Internal note changed scheduled follow-up");
  }

  console.log("PASS: Internal note preserves scheduled follow-up");



  const { error: contactError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_activity_type: "manual_contact",
      activity_content: "Called customer about outstanding invoice.",
    }
  );

  if (contactError) throw contactError;

  const { data: afterContact, error: afterError } = await a
    .from("collection_cases")
    .select("last_contact_at")
    .eq("id", caseId)
    .single();

  if (afterError) throw afterError;

  if (!afterContact.last_contact_at) {
    throw new Error("FAIL: Manual contact did not update timestamp");
  }

  console.log("PASS: Manual contact updates last-contact timestamp");

  const { data: completedCase, error: completedCaseError } = await a
    .from("collection_cases")
    .select("status,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (completedCaseError) throw completedCaseError;

  if (completedCase.next_follow_up_at !== null) {
    throw new Error("FAIL: Manual contact did not clear appointment");
  }

  if (completedCase.status !== "awaiting_reply") {
    throw new Error("FAIL: Manual contact did not set awaiting_reply");
  }

  console.log("PASS: Manual contact clears scheduled appointment");
  console.log("PASS: Manual contact transitions case to awaiting_reply");



  const { error: foreignError } = await b.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_activity_type: "internal_note",
      activity_content: "Unauthorized cross-company note",
    }
  );

  assertRejected(foreignError, "Cross-company activity");

  const { error: invalidTypeError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_activity_type: "customer_reply",
      activity_content: "Unverified reply",
    }
  );

  assertRejected(invalidTypeError, "Unsupported activity type");

  const { error: emptyContentError } = await a.rpc(
    "record_collection_activity",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_activity_type: "internal_note",
      activity_content: "   ",
    }
  );

  assertRejected(emptyContentError, "Empty activity content");

  console.log("\nALL COLLECTION ACTIVITY TESTS PASSED");
} finally {
  console.log("\nTemporary test records (for controlled cleanup):");
  console.log(JSON.stringify({
    organizationId: orgA.organization_id,
    customerId,
    invoiceId,
    caseId,
  }, null, 2));
}
