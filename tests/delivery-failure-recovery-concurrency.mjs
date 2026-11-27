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
const recoveryEmail = `recovery-${randomUUID()}@example.invalid`;
const recoveryPassword = randomUUID() + "Aa1!";
let recoveryUserId;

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
    "collection_delivery_failure_acknowledgements",
    "collection_delivery_reconciliations",
    "organization_members",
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


  const { error: completionError } = await admin.rpc(
    "complete_collection_message_delivery",
    {
      target_delivery_id: deliveryId,
      target_status: "failed",
      target_gmail_message_id: null,
      target_error_code: "preparation_failed",
      target_gmail_thread_id: null,
    }
  );

  assert.ifError(completionError);

  const { data: createdUser, error: userError } =
    await admin.auth.admin.createUser({
      email: recoveryEmail,
      password: recoveryPassword,
      email_confirm: true,
    });

  assert.ifError(userError);
  recoveryUserId = createdUser.user.id;

  await insert("organization_members", {
    organization_id: org,
    user_id: recoveryUserId,
    role: "owner",
  });

  const publicKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  assert.ok(publicKey, "Supabase public key unavailable");

  async function authenticatedClient() {
    const client = createClient(url, publicKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { error } = await client.auth.signInWithPassword({
      email: recoveryEmail,
      password: recoveryPassword,
    });

    assert.ifError(error);
    return client;
  }

  const workerA = await authenticatedClient();
  const workerB = await authenticatedClient();

  console.log("PASS: Two independent authenticated sessions");

  async function unresolvedFailures(client) {
    const { data, error } = await client
      .from("collection_message_deliveries")
      .select("id,collection_delivery_failure_acknowledgements!left(delivery_id)")
      .eq("organization_id", org)
      .eq("case_id", collectionCase)
      .eq("origin", "automatic")
      .eq("status", "failed")
      .is("collection_delivery_failure_acknowledgements", null);

    assert.ifError(error);
    return data;
  }

  const before = await unresolvedFailures(workerA);

  assert.equal(before.length, 1);
  assert.equal(before[0].id, deliveryId);

  console.log("PASS: Unacknowledged failure visible through PostgREST");

  const args = {
    target_organization_id: org,
    target_delivery_id: deliveryId,
  };

  const results = await Promise.all([
    workerA.rpc("acknowledge_automatic_delivery_failure", args),
    workerB.rpc("acknowledge_automatic_delivery_failure", args),
  ]);

  for (const result of results) {
    assert.ifError(result.error);
  }

  assert.equal(results.filter(r => r.data === true).length, 1);
  assert.equal(results.filter(r => r.data === false).length, 1);

  console.log("PASS: Exactly one concurrent acknowledgement succeeded");

  const { data: audit, error: auditError } = await workerA
    .from("collection_delivery_failure_acknowledgements")
    .select("*")
    .eq("delivery_id", deliveryId);

  assert.ifError(auditError);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].organization_id, org);
  assert.equal(audit[0].acknowledged_by, recoveryUserId);

  console.log("PASS: Authenticated audit visibility and correct actor");

  const after = await unresolvedFailures(workerB);

  assert.equal(after.length, 0);

  console.log("PASS: Acknowledged failure excluded by PostgREST filter");

  const { error: deleteError } = await workerA
    .from("collection_delivery_failure_acknowledgements")
    .delete()
    .eq("delivery_id", deliveryId);

  assert.ok(deleteError, "Authenticated audit deletion was permitted");

  console.log("PASS: Authenticated user cannot delete recovery audit");

  const { data: delivery, error: deliveryError } = await admin
    .from("collection_message_deliveries")
    .select("status,error_code,gmail_message_id,gmail_thread_id")
    .eq("id", deliveryId)
    .single();

  assert.ifError(deliveryError);
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.error_code, "preparation_failed");
  assert.equal(delivery.gmail_message_id, null);
  assert.equal(delivery.gmail_thread_id, null);

  console.log("PASS: Original delivery preserved");

  const { data: repeated, error: repeatedError } =
    await workerA.rpc("acknowledge_automatic_delivery_failure", args);

  assert.ifError(repeatedError);
  assert.equal(repeated, false);

  console.log("PASS: Subsequent acknowledgement is idempotent");

  const { data: updatedCase, error: caseError } = await admin
    .from("collection_cases")
    .select("status,last_contact_at")
    .eq("id", collectionCase)
    .single();

  assert.ifError(caseError);
  assert.equal(updatedCase.status, "not_contacted");
  assert.equal(updatedCase.last_contact_at, null);

  console.log("PASS: Acknowledgement does not record customer contact");
  console.log("PASS: Concurrent recovery integration test");

} finally {
  try {
    await cleanup();
  } finally {
    if (recoveryUserId) {
      const { error } = await admin.auth.admin.deleteUser(recoveryUserId);
      assert.ifError(error);
      console.log("PASS: Synthetic authentication user removed");
    }
  }
}
