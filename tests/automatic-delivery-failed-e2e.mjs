import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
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
    name: "Recensa Pre-submission Failure Test",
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


  function loadModule(path, dependencies = {}) {
    const compiled = ts.transpileModule(
      fs.readFileSync(path, "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }
    ).outputText;

    const exports = {};

    vm.runInNewContext(compiled, {
      exports,
      console,
      Date,
      Error,
      require(name) {
        if (!(name in dependencies)) {
          throw new Error(`Unexpected dependency: ${name}`);
        }
        return dependencies[name];
      },
    });

    return exports;
  }

  const coordinator = loadModule(
    "src/lib/company-email/automatic-delivery-coordinator.ts"
  );

  const worker = loadModule(
    "src/lib/company-email/automatic-delivery-worker-core.ts",
    {
      "./automatic-delivery-coordinator": coordinator,
    }
  );

  let sendCalls = 0;

  const simulatedMessageId = `test-${randomUUID()}`;
  const simulatedThreadId = `thread-${randomUUID()}`;

  const dependencies = {
    enabled: true,
    mailAdmin: () => ({
      from: (...args) => admin.from(...args),

      async rpc(name, args) {
        if (name === "validate_claimed_automatic_delivery") {
          const { error } = await admin
            .from("invoices")
            .update({
              outstanding_amount: 0,
              status: "paid",
            })
            .eq("id", invoice)
            .eq("organization_id", org);

          assert.ifError(error);

          console.log("PASS: Invoice paid immediately before final validation");
        }

        return admin.rpc(name, args);
      },
    }),

    async getGoogleAccessToken(connectionId) {
      assert.equal(connectionId, mailbox);
      return "SIMULATED_ACCESS_TOKEN";
    },

    async sendGoogleMessage(message) {
      sendCalls++;

      assert.equal(message.accessToken, "SIMULATED_ACCESS_TOKEN");
      assert.equal(message.from, "sender@example.invalid");
      assert.equal(message.to, "customer@example.invalid");
      assert.ok(message.subject.trim());
      assert.ok(message.body.trim());

      console.log("PASS: Simulated transport received valid message");

      return {
        messageId: simulatedMessageId,
        threadId: simulatedThreadId,
      };
    },
  };

  const result = await worker.runAutomaticCollectionDelivery(
    collectionCase,
    mailbox,
    dependencies
  );

  console.log("Worker outcome:", result.status);

  assert.equal(result.status, "failed");
  assert.equal(sendCalls, 0);
  assert.ok(result.deliveryId);

  const { data: delivery, error: deliveryError } = await admin
    .from("collection_message_deliveries")
    .select("id,status,gmail_message_id,gmail_thread_id")
    .eq("id", result.deliveryId)
    .eq("organization_id", org)
    .single();

  assert.ifError(deliveryError);
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.gmail_message_id, null);
  assert.equal(delivery.gmail_thread_id, null);

  console.log("PASS: Pre-submission failure persisted");

  const { data: updatedCase, error: caseError } = await admin
    .from("collection_cases")
    .select("status,last_contact_at")
    .eq("id", collectionCase)
    .single();

  assert.ifError(caseError);
  assert.equal(updatedCase.status, "not_contacted");
  assert.equal(updatedCase.last_contact_at, null);

  console.log("PASS: Collection case remains uncontacted");

  const repeated = await worker.runAutomaticCollectionDelivery(
    collectionCase,
    mailbox,
    dependencies
  );

  assert.equal(repeated.status, "blocked");
  assert.equal(sendCalls, 0);

  console.log("PASS: Repeated execution prevented duplicate sending");
  console.log("PASS: End-to-end pre-submission safety verified");

} finally {
  await cleanup();
}
