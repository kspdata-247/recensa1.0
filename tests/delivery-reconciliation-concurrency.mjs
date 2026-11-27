import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

let input = "";
for await (const chunk of process.stdin) input += chunk;

const key = JSON.parse(input).find(
  k => k.name === "service_role"
)?.api_key;

assert.ok(key, "Service-role key unavailable");

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
assert.ok(url, "Supabase URL unavailable");

const makeClient = () => createClient(url, key, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});

const admin = makeClient();
const workerA = makeClient();
const workerB = makeClient();

const org = randomUUID();
const accountingConnection = randomUUID();
const customer = randomUUID();
const invoice = randomUUID();
const collectionCase = randomUUID();
const mailbox = randomUUID();
const secondInvoice = randomUUID();
const secondCase = randomUUID();

const now = new Date().toISOString();
const due = new Date(Date.now() - 30 * 86400000)
  .toISOString().slice(0, 10);

async function insert(table, values) {
  const { error } = await admin.from(table).insert(values);
  if (error) throw new Error(`${table}: ${error.message}`);
}

async function cleanup() {
  const tables = [
    "collection_delivery_reconciliations",
    "collection_message_deliveries",
    "collection_message_drafts",
    "collection_activities",
    "collection_automation_queue",
    "collection_cases",
    "accounting_invoice_mappings",
    "invoices",
    "customers",
    "company_email_connections",
    "accounting_connections",
    "collection_automation_settings",
  ];

  for (const table of tables) {
    const { error } = await admin
      .from(table)
      .delete()
      .eq("organization_id", org);

    if (error) {
      console.error(`Cleanup warning: ${table}: ${error.message}`);
    }
  }

  const { error } = await admin
    .from("organizations")
    .delete()
    .eq("id", org);

  if (error) throw new Error(`Organization cleanup: ${error.message}`);

  const { data, error: verifyError } = await admin
    .from("organizations")
    .select("id")
    .eq("id", org);

  assert.ifError(verifyError);
  assert.equal(data.length, 0);
  console.log("PASS: Synthetic organization removed");
}

try {
  console.log("Synthetic organization:", org);

  await insert("organizations", {
    id: org,
    name: "Recensa Concurrency Test",
  });

  await insert("customers", {
    id: customer,
    organization_id: org,
    name: "Synthetic Customer",
    email: "customer@example.invalid",
  });

  await insert("invoices", {
    id: invoice,
    organization_id: org,
    customer_id: customer,
    invoice_number: `TEST-${invoice.slice(0, 8)}`,
    currency: "USD",
    total_amount: 1000,
    outstanding_amount: 1000,
    due_date: due,
    status: "open",
  });

  await insert("collection_cases", {
    id: collectionCase,
    organization_id: org,
    invoice_id: invoice,
    status: "not_contacted",
  });

  await insert("invoices", {
    id: secondInvoice,
    organization_id: org,
    customer_id: customer,
    invoice_number: `TEST-${secondInvoice.slice(0, 8)}`,
    currency: "USD",
    total_amount: 500,
    outstanding_amount: 500,
    due_date: due,
    status: "open",
  });

  await insert("collection_cases", {
    id: secondCase,
    organization_id: org,
    invoice_id: secondInvoice,
    status: "not_contacted",
  });

  await insert("accounting_connections", {
    id: accountingConnection,
    organization_id: org,
    external_company_id: `test-${org}`,
    status: "connected",
    last_sync_completed_at: now,
  });

  await insert("accounting_invoice_mappings", {
    organization_id: org,
    connection_id: accountingConnection,
    invoice_id: invoice,
    external_invoice_id: `test-${invoice}`,
    last_synced_at: now,
  });

  await insert("accounting_invoice_mappings", {
    organization_id: org,
    connection_id: accountingConnection,
    invoice_id: secondInvoice,
    external_invoice_id: `test-${secondInvoice}`,
    last_synced_at: now,
  });


  await insert("company_email_connections", {
    id: mailbox,
    organization_id: org,
    provider: "google",
    email_address: "sender@example.invalid",
    status: "connected",
    gmail_read_enabled: true,
  });

  await insert("gmail_reply_sync_state", {
    connection_id: mailbox,
    organization_id: org,
    sync_status: "healthy",
    last_success_at: now,
  });

  await insert("collection_automation_settings", {
    organization_id: org,
    enabled: true,
    activated_at: now,
  });

  console.log("PASS: Synthetic fixtures created");

  const { data: draft, error: draftError } = await admin.rpc(
    "prepare_automatic_collection_message",
    { target_case_id: collectionCase }
  );

  assert.ifError(draftError);
  assert.ok(draft);


  const { data: deliveryId, error: claimError } = await admin.rpc(
    "claim_automatic_collection_message_delivery",
    {
      target_case_id: collectionCase,
      target_draft_id: draft,
      target_connection_id: mailbox,
    }
  );

  assert.ifError(claimError);
  assert.ok(deliveryId);

  const requestedAt = new Date(Date.now() - 1800000).toISOString();
  const sentAt = new Date(Date.now() - 1200000).toISOString();
  const messageId = `synthetic-${randomUUID()}`;
  const threadId = `synthetic-${randomUUID()}`;

  const { error: updateError } = await admin
    .from("collection_message_deliveries")
    .update({
      status: "unknown",
      requested_at: requestedAt,
      completed_at: new Date().toISOString(),
      error_code: "outcome_unknown",
    })
    .eq("id", deliveryId)
    .eq("organization_id", org);

  assert.ifError(updateError);

  const args = {
    target_delivery_id: deliveryId,
    target_organization_id: org,
    target_connection_id: mailbox,
    target_gmail_message_id: messageId,
    target_gmail_thread_id: threadId,
    target_sent_at: sentAt,
  };

  const results = await Promise.all([
    workerA.rpc("reconcile_verified_collection_delivery", args),
    workerB.rpc("reconcile_verified_collection_delivery", args),
  ]);

  for (const result of results) {
    assert.ifError(result.error);
  }

  assert.equal(results.filter(r => r.data === true).length, 1);
  assert.equal(results.filter(r => r.data === false).length, 1);

  console.log("PASS: Exactly one concurrent reconciliation succeeded");

  const { data: delivery, error: deliveryError } = await admin
    .from("collection_message_deliveries")
    .select("status,gmail_message_id,gmail_thread_id,error_code,completed_at")
    .eq("id", deliveryId)
    .single();

  assert.ifError(deliveryError);
  assert.equal(delivery.status, "sent");
  assert.equal(delivery.gmail_message_id, messageId);
  assert.equal(delivery.gmail_thread_id, threadId);
  assert.equal(delivery.error_code, null);
  assert.equal(Date.parse(delivery.completed_at), Date.parse(sentAt));

  console.log("PASS: Final delivery state is correct");

  const { data: audit, error: auditError } = await admin
    .from("collection_delivery_reconciliations")
    .select("*")
    .eq("delivery_id", deliveryId);

  assert.ifError(auditError);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].previous_status, "unknown");

  console.log("PASS: Exactly one reconciliation audit record");

  const { data: activities, error: activityError } = await admin
    .from("collection_activities")
    .select("id,content")
    .eq("organization_id", org)
    .eq("case_id", collectionCase)
    .eq("content", "Previous email delivery verified through Gmail.");

  assert.ifError(activityError);
  assert.equal(activities.length, 1);

  console.log("PASS: Exactly one reconciliation activity");

  const { data: updatedCase, error: caseError } = await admin
    .from("collection_cases")
    .select("status,last_contact_at")
    .eq("id", collectionCase)
    .single();

  assert.ifError(caseError);
  assert.equal(updatedCase.status, "awaiting_reply");
  assert.equal(Date.parse(updatedCase.last_contact_at), Date.parse(sentAt));

  console.log("PASS: Collection case correctly updated");

  const { data: repeated, error: repeatedError } = await admin.rpc(
    "reconcile_verified_collection_delivery",
    args
  );

  assert.ifError(repeatedError);
  assert.equal(repeated, false);

  console.log("PASS: Subsequent reconciliation is idempotent");
  console.log("PASS: Concurrent reconciliation integration test");

} finally {
  await cleanup();
}
