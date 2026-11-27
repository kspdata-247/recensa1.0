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
const connection = randomUUID();
const now = new Date().toISOString();
const due = new Date(Date.now() - 30 * 86400000)
  .toISOString().slice(0, 10);

async function insert(table, values) {
  const { error } = await admin.from(table).insert(values);
  assert.ifError(error);
}

async function rpc(client, name, args) {
  const { data, error } = await client.rpc(name, args);
  assert.ifError(error);
  return data;
}

async function rows(table, columns = "*") {
  const { data, error } = await admin
    .from(table)
    .select(columns)
    .eq("organization_id", org);

  assert.ifError(error);
  return data;
}

async function cleanup() {
  const tables = [
    "collection_message_deliveries",
    "collection_message_drafts",
    "collection_activities",
    "collection_automation_queue",
    "collection_cases",
    "accounting_invoice_mappings",
    "accounting_customer_mappings",
    "invoices",
    "customers",
    "collection_automation_settings",
    "accounting_connections",
  ];

  for (const table of tables) {
    const { error } = await admin
      .from(table)
      .delete()
      .eq("organization_id", org);

    assert.ifError(error);
  }

  const { error } = await admin
    .from("organizations")
    .delete()
    .eq("id", org);

  assert.ifError(error);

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
    name: "Synthetic Enrollment Concurrency Test",
  });

  await insert("accounting_connections", {
    id: connection,
    organization_id: org,
    external_company_id: `test-${org}`,
    status: "connected",
  });

  await insert("collection_automation_settings", {
    organization_id: org,
    enabled: true,
    activated_at: now,
  });

  const invoiceCount = 10;

  const invoices = Array.from(
    { length: invoiceCount },
    (_, i) => ({
      Id: `TEST-${i + 1}`,
      DocNumber: `TEST-${i + 1}`,
      CustomerRef: { value: "C1" },
      CurrencyRef: { value: "USD" },
      TotalAmt: 100,
      Balance: 100,
      DueDate: due,
    })
  );

  const { error: importError } = await admin.rpc(
    "import_quickbooks_snapshot",
    {
      target_connection_id: connection,
      customer_rows: [
        { Id: "C1", DisplayName: "Synthetic Customer" },
      ],
      invoice_rows: invoices,
    }
  );

  assert.ifError(importError);

  assert.equal((await rows("invoices")).length, invoiceCount);
  assert.equal((await rows("collection_cases")).length, 0);

  console.log("PASS: Accounting snapshot imported");

  const enroll = client => rpc(
    client,
    "enroll_overdue_collection_cases",
    { target_connection_id: connection }
  );

  const results = await Promise.allSettled([
    enroll(workerA),
    enroll(workerB),
  ]);

  for (const result of results) {
    assert.equal(
      result.status,
      "fulfilled",
      String(result.reason ?? "")
    );
  }

  const counts = results.map(result => result.value);

  console.log("Concurrent enrollment counts:", counts);

  assert.deepEqual(
    [...counts].sort((a, b) => a - b),
    [0, invoiceCount]
  );

  const cases = await rows(
    "collection_cases",
    "id,invoice_id,status"
  );

  assert.equal(cases.length, invoiceCount);
  assert.equal(
    new Set(cases.map(c => c.invoice_id)).size,
    invoiceCount
  );

  assert.ok(cases.every(c => c.status === "not_contacted"));

  console.log("PASS: Concurrent enrollment prevented duplicates");

  assert.equal(await enroll(admin), 0);

  console.log("PASS: Repeated enrollment is idempotent");

  assert.ok(
    (await rows("invoices", "outstanding_amount"))
      .every(i => Number(i.outstanding_amount) === 100)
  );

  assert.equal(
    (await rows("collection_message_drafts")).length, 0
  );

  assert.equal(
    (await rows("collection_message_deliveries")).length, 0
  );

  console.log("PASS: Invoice balances unchanged");
  console.log("PASS: No communications generated");
  console.log("PASS: Concurrent enrollment integration test");

} finally {
  await cleanup();
}
