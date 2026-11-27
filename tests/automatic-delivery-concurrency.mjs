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

const now = new Date().toISOString();
const due = new Date(Date.now() - 30 * 86400000)
  .toISOString().slice(0, 10);

async function insert(table, values) {
  const { error } = await admin.from(table).insert(values);
  if (error) throw new Error(`${table}: ${error.message}`);
}

async function cleanup() {
  const tables = [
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

  console.log("PASS: Automatic draft prepared");

  const { data: unclaimedDraft, error: unclaimedError } = await admin
    .from("collection_message_drafts")
    .select("id,collection_message_deliveries(id)")
    .eq("id", draft)
    .single();

  assert.ifError(unclaimedError);
  assert.equal(unclaimedDraft.collection_message_deliveries, null);

  console.log("PASS: Unclaimed PostgREST relationship verified");


  const args = {
    target_case_id: collectionCase,
    target_draft_id: draft,
    target_connection_id: mailbox,
  };

  const results = await Promise.all([
    workerA.rpc("claim_automatic_collection_message_delivery", args),
    workerB.rpc("claim_automatic_collection_message_delivery", args),
  ]);

  const successes = results.filter(r => !r.error && r.data);
  const failures = results.filter(r => r.error);

  console.log("Successful claims:", successes.length);
  console.log("Rejected claims:", failures.length);

  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);

  const { data: deliveries, error: deliveryError } = await admin
    .from("collection_message_deliveries")
    .select("id,status")
    .eq("organization_id", org);

  assert.ifError(deliveryError);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, "sending");
  assert.equal(deliveries[0].id, successes[0].data);

  console.log("PASS: Concurrent duplicate claim prevented");

  const { data: relationship, error: relationshipError } = await admin
    .from("collection_message_drafts")
    .select("id,collection_message_deliveries(id)")
    .eq("id", draft)
    .single();

  assert.ifError(relationshipError);
  const relation = relationship.collection_message_deliveries;

  console.log("Relationship shape:",
    relation === null ? "null" :
    Array.isArray(relation) ? "array" : typeof relation
  );

  console.log("Relationship data:", JSON.stringify(relation));

  const relatedDeliveries = Array.isArray(relation)
    ? relation
    : relation === null ? [] : [relation];

  assert.equal(relatedDeliveries.length, 1);
  assert.equal(relatedDeliveries[0].id, successes[0].data);

  console.log("PASS: Populated PostgREST relationship verified");

} finally {
  await cleanup();
}
