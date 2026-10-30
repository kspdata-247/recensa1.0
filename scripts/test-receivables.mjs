import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

const accounts = [
  [process.env.TEST_USER_A_EMAIL, process.env.TEST_USER_A_PASSWORD],
  [process.env.TEST_USER_B_EMAIL, process.env.TEST_USER_B_PASSWORD],
];

assert.ok(url && key, "Missing Supabase configuration");
assert.ok(accounts.every(([e, p]) => e && p), "Missing test credentials");

const runId = randomUUID();
const users = [];
const created = [];

function makeClient() {
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

async function requireSuccess(result, label) {
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  return result.data;
}

try {
  for (const [email, password] of accounts) {
    const db = makeClient();

    await requireSuccess(
      await db.auth.signInWithPassword({ email, password }),
      "Login"
    );

    const memberships = await requireSuccess(
      await db.from("organization_members").select("organization_id"),
      "Membership lookup"
    );

    assert.equal(memberships.length, 1);

    users.push({
      db,
      organizationId: memberships[0].organization_id,
    });
  }

  const [a, b] = users;

  assert.notEqual(a.organizationId, b.organizationId);

  for (const user of users) {
    const customer = await requireSuccess(
      await user.db.from("customers").insert({
        organization_id: user.organizationId,
        name: `Security Test ${runId}`,
        email: "test@example.invalid",
      }).select("id").single(),
      "Create customer"
    );

    created.push({ db: user.db, customerId: customer.id });

    const invoice = await requireSuccess(
      await user.db.from("invoices").insert({
        organization_id: user.organizationId,
        customer_id: customer.id,
        invoice_number: `TEST-${runId}`,
        currency: "USD",
        total_amount: 100,
        outstanding_amount: 75,
        due_date: "2026-10-01",
      }).select("id").single(),
      "Create invoice"
    );

    created[created.length - 1].invoiceId = invoice.id;

    console.log("PASS: Customer and invoice created");
  }

  for (const [current, other] of [[a, b], [b, a]]) {
    const otherRecord = created.find(
      (record) => record.db === other.db
    );

    const visible = await requireSuccess(
      await current.db.from("invoices")
        .select("id")
        .eq("id", otherRecord.invoiceId),
      "Cross-company read"
    );

    assert.equal(visible.length, 0);

    const changed = await current.db.from("invoices")
      .update({ outstanding_amount: 1 })
      .eq("id", otherRecord.invoiceId)
      .select("id");

    assert.ok(
      changed.error || changed.data?.length === 0,
      "Cross-company update succeeded"
    );

    const invalid = await current.db.from("invoices").insert({
      organization_id: current.organizationId,
      customer_id: otherRecord.customerId,
      invoice_number: `INVALID-${runId}`,
      total_amount: 100,
      outstanding_amount: 50,
      due_date: "2026-10-01",
    });

    assert.ok(invalid.error, "Cross-company customer link accepted");

    console.log("PASS: Cross-company invoice access blocked");
  }

  const invalidBalance = await a.db.from("invoices").insert({
    organization_id: a.organizationId,
    customer_id: created[0].customerId,
    invoice_number: `BALANCE-${runId}`,
    total_amount: 100,
    outstanding_amount: 150,
    due_date: "2026-10-01",
  });

  assert.ok(invalidBalance.error, "Invalid invoice balance accepted");

  console.log("PASS: Invalid invoice balance rejected");
  console.log("\nALL RECEIVABLES TESTS PASSED");

} finally {
  for (const record of created) {
    if (record.invoiceId) {
      const result = await record.db.from("invoices")
        .delete().eq("id", record.invoiceId).select("id");

      if (result.error || result.data?.length !== 1) {
        console.error("WARNING: Invoice cleanup incomplete", record.invoiceId);
      }
    }

    const result = await record.db.from("customers")
      .delete().eq("id", record.customerId).select("id");

    if (result.error || result.data?.length !== 1) {
      console.error("WARNING: Customer cleanup incomplete", record.customerId);
    }
  }

  console.log("Test cleanup finished");
}
