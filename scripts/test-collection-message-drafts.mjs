import fs from "node:fs";
import crypto from "node:crypto";
import assert from "node:assert/strict";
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

async function login(db, email, password) {
  const { data, error } = await db.auth.signInWithPassword({
    email,
    password,
  });
  if (error) throw error;
  return data.user.id;
}

async function organization(db) {
  const { data, error } = await db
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

function rejected(error, description) {
  assert.ok(error, `${description} should have been rejected`);
  console.log(`PASS: ${description}`);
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

const orgA = await organization(a);
const orgB = await organization(b);

assert.ok(["owner", "admin"].includes(orgA.role));
assert.notEqual(orgA.organization_id, orgB.organization_id);

const prefix = `DRAFT-${crypto.randomUUID().slice(0, 8)}`;

let customerId;
let invoiceId;
let caseId;
let draftId;

try {
  const { data: customer, error: customerError } = await a
    .from("customers")
    .insert({
      organization_id: orgA.organization_id,
      name: "Communication Draft Test",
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

  const baseline = await a
    .from("collection_cases")
    .select("status,last_contact_at,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (baseline.error) throw baseline.error;

  // 1. Create draft.
  const { data: createdDraft, error: createError } = await a.rpc(
    "save_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: null,
      draft_subject: "Payment reminder",
      draft_body: "Please review the outstanding invoice.",
    }
  );

  if (createError) throw createError;
  draftId = createdDraft;
  assert.ok(draftId);
  console.log("PASS: Draft created");

  // 2. Verify draft state.
  const { data: initial, error: initialError } = await a
    .from("collection_message_drafts")
    .select("*")
    .eq("id", draftId)
    .single();

  if (initialError) throw initialError;
  assert.equal(initial.status, "draft");
  assert.equal(initial.approved_by, null);
  assert.equal(initial.approved_at, null);
  console.log("PASS: Initial approval state");

  // 3. Cross-organization read isolation.
  const foreignRead = await b
    .from("collection_message_drafts")
    .select("id")
    .eq("id", draftId);

  if (foreignRead.error) throw foreignRead.error;
  assert.equal(foreignRead.data.length, 0);
  console.log("PASS: Cross-organization read isolation");

  // 4. Cross-organization approval rejected.
  const foreignApproval = await b.rpc(
    "approve_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
    }
  );

  rejected(foreignApproval.error, "Cross-organization approval");

  // 5. Cross-organization editing rejected.
  const foreignEdit = await b.rpc(
    "save_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
      draft_subject: "Unauthorized edit",
      draft_body: "Unauthorized content",
    }
  );

  rejected(foreignEdit.error, "Cross-organization editing");

  // 6. Direct writes rejected.
  const directUpdate = await a
    .from("collection_message_drafts")
    .update({ subject: "Direct modification" })
    .eq("id", draftId)
    .select("id");

  if (directUpdate.error) {
    console.log("PASS: Direct update rejected");
  } else {
    assert.equal(directUpdate.data.length, 0);
    console.log("PASS: Direct update blocked");
  }

  // Verify the direct update did not change the stored subject.
  const afterDirectUpdate = await a
    .from("collection_message_drafts")
    .select("subject")
    .eq("id", draftId)
    .single();

  if (afterDirectUpdate.error) throw afterDirectUpdate.error;
  assert.equal(afterDirectUpdate.data.subject, "Payment reminder");
  console.log("PASS: Direct update did not modify stored content");

  // Direct insertion must not create a record.
  const directInsert = await a
    .from("collection_message_drafts")
    .insert({
      organization_id: orgA.organization_id,
      case_id: caseId,
      subject: "Unauthorized insertion",
      body: "This must not be saved.",
      created_by: initial.created_by,
    })
    .select("id");

  assert.ok(directInsert.error, "Direct insert unexpectedly succeeded");
  console.log("PASS: Direct insertion rejected");

  // Direct deletion must not remove the existing draft.
  const directDelete = await a
    .from("collection_message_drafts")
    .delete()
    .eq("id", draftId)
    .select("id");

  if (!directDelete.error) {
    assert.equal(directDelete.data.length, 0);
  }

  const afterDirectDelete = await a
    .from("collection_message_drafts")
    .select("id")
    .eq("id", draftId)
    .single();

  if (afterDirectDelete.error) throw afterDirectDelete.error;
  assert.equal(afterDirectDelete.data.id, draftId);
  console.log("PASS: Direct deletion did not remove draft");

  // 7. Approve draft.
  const approval = await a.rpc(
    "approve_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
    }
  );

  if (approval.error) throw approval.error;
  assert.equal(approval.data, draftId);

  const approved = await a
    .from("collection_message_drafts")
    .select("status,approved_by,approved_at")
    .eq("id", draftId)
    .single();

  if (approved.error) throw approved.error;
  assert.equal(approved.data.status, "approved");
  assert.ok(approved.data.approved_by);
  assert.ok(approved.data.approved_at);
  console.log("PASS: Draft approved");

  // 8. Duplicate approval rejected.
  const duplicate = await a.rpc(
    "approve_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
    }
  );

  rejected(duplicate.error, "Duplicate approval");

  // 9. Editing invalidates approval.
  const edit = await a.rpc(
    "save_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
      draft_subject: "Updated payment reminder",
      draft_body: "Please confirm your expected payment date.",
    }
  );

  if (edit.error) throw edit.error;

  const edited = await a
    .from("collection_message_drafts")
    .select("status,approved_by,approved_at,subject")
    .eq("id", draftId)
    .single();

  if (edited.error) throw edited.error;
  assert.equal(edited.data.status, "draft");
  assert.equal(edited.data.approved_by, null);
  assert.equal(edited.data.approved_at, null);
  assert.equal(edited.data.subject, "Updated payment reminder");
  console.log("PASS: Editing invalidates approval");

  // 10. Reject empty content.
  const invalid = await a.rpc(
    "save_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
      draft_subject: "",
      draft_body: "Some content",
    }
  );

  rejected(invalid.error, "Empty subject");

  // 11. Confirm collection case unchanged.
  const after = await a
    .from("collection_cases")
    .select("status,last_contact_at,next_follow_up_at")
    .eq("id", caseId)
    .single();

  if (after.error) throw after.error;
  assert.deepEqual(after.data, baseline.data);
  console.log("PASS: Collection case unchanged");

  // 12. Confirm invoice balance unchanged.
  const invoiceAfter = await a
    .from("invoices")
    .select("outstanding_amount,status")
    .eq("id", invoiceId)
    .single();

  if (invoiceAfter.error) throw invoiceAfter.error;
  assert.equal(Number(invoiceAfter.data.outstanding_amount), 100);
  assert.equal(invoiceAfter.data.status, "open");
  console.log("PASS: Invoice balance unchanged");

  // Verify disputed cases cannot save or approve routine reminders.
  const { error: disputeError } = await a.rpc(
    "open_invoice_dispute",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      dispute_reason: "Synthetic test dispute — no customer contacted",
    }
  );

  if (disputeError) throw disputeError;

  const blockedSave = await a.rpc(
    "save_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
      draft_subject: "Should be blocked",
      draft_body: "This message must not be saved.",
    }
  );

  rejected(blockedSave.error, "Draft editing during dispute");

  const blockedApproval = await a.rpc(
    "approve_collection_message_draft",
    {
      target_organization_id: orgA.organization_id,
      target_case_id: caseId,
      target_draft_id: draftId,
    }
  );

  rejected(blockedApproval.error, "Draft approval during dispute");

  console.log("\nPASS: Communication draft lifecycle tests completed");
} finally {
  console.log("\nTest records:");
  console.log({
    organizationId: orgA.organization_id,
    customerId,
    invoiceId,
    caseId,
    draftId,
  });
  console.log("Records retained for controlled cleanup.");
}
