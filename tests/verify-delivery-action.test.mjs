import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

const caseId = "12345678-1234-4234-8234-123456789abc";
const deliveryId = "22345678-1234-4234-8234-123456789abc";
const organizationId = "organization-1";

function fixture(options = {}) {
  const calls = [];
  const queries = [];

  const delivery = {
    id: deliveryId,
    draft_id: "draft-1",
    connection_id: "connection-1",
    status: "unknown",
    sender_email: "billing@example.com",
    recipient_email: "customer@example.com",
    requested_at: new Date(Date.now() - 3600000).toISOString(),
    ...options.delivery,
  };

  const rows = {
    organization_members: {
      data: [{ organization_id: organizationId, role: "owner" }],
    },
    collection_message_deliveries: { data: delivery },
    company_email_connections: {
      data: {
        id: "connection-1",
        email_address: delivery.sender_email,
      },
    },
    collection_message_drafts: {
      data: { subject: "Reminder", body: "Please review your invoice." },
    },
    ...options.rows,
  };

  function from(table) {
    calls.push(table);

    const query = { table, filters: [] };
    queries.push(query);

    const result = rows[table];
    assert.ok(result, `Unexpected table: ${table}`);

    const chain = {
      select() { return chain; },
      eq(key, value) {
        query.filters.push([key, value]);
        return chain;
      },
      limit() { return chain; },
      maybeSingle() { return Promise.resolve(result); },
      then(resolve, reject) {
        return Promise.resolve(result).then(resolve, reject);
      },
    };

    return chain;
  }

  const evidence = {
    status: "verified",
    messageId: "gmail-1",
    threadId: "thread-1",
    sentAt: new Date(Date.now() - 1800000).toISOString(),
  };

  const dependencies = {
    "next/cache": {
      revalidatePath(path) {
        calls.push(["revalidate", path]);
      },
    },
    "next/navigation": {
      redirect(path) {
        throw new Error(`REDIRECT:${path}`);
      },
    },
    "@/lib/supabase/server": {
      async createClient() {
        return {
          auth: {
            async getUser() {
              calls.push("auth");
              return {
                data: {
                  user: options.unauthenticated
                    ? null
                    : { id: "user-1" },
                },
              };
            },
          },
          from,
        };
      },
    },
    "@/lib/company-email/send-google": {
      mailAdmin() {
        calls.push("admin");
        return {
          from,
          async rpc(name, args) {
            calls.push(["rpc", name, args]);
            return options.rpcResult ?? { data: true };
          },
        };
      },
    },
    "@/lib/company-email/verify-google-delivery": {
      async verifyGoogleDelivery(input) {
        calls.push(["verify", input]);
        return options.verification ?? evidence;
      },
    },
  };

  const source = fs.readFileSync(
    "src/app/dashboard/follow-ups/[id]/verify-delivery-action.ts",
    "utf8",
  );

  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const exports = {};

  vm.runInNewContext(compiled, {
    exports,
    console: { error() {} },
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });

  const form = new FormData();
  form.set("case_id", options.caseId ?? caseId);
  form.set("delivery_id", options.deliveryId ?? deliveryId);

  return {
    run: () => exports.verifyPreviousDelivery(form),
    calls,
    queries,
    evidence,
    delivery,
  };
}

function assertNoVerification(f) {
  assert.equal(
    f.calls.some(c => Array.isArray(c) && c[0] === "verify"),
    false,
  );
  assertNoReconciliation(f);
}

function assertNoReconciliation(f) {
  assert.equal(
    f.calls.some(c => Array.isArray(c) && c[0] === "rpc"),
    false,
  );
}

test("invalid delivery identifier prevents all operations", async () => {
  const f = fixture({ deliveryId: "invalid" });
  await assert.rejects(f.run(), /Invalid delivery verification request/);
  assert.equal(f.calls.length, 0);
});

test("unauthenticated user cannot verify deliveries", async () => {
  const f = fixture({ unauthenticated: true });
  await assert.rejects(f.run(), /REDIRECT:\/login/);
  assert.equal(f.calls.includes("admin"), false);
  assertNoVerification(f);
});

for (const memberships of [
  [],
  [{ organization_id: organizationId, role: "member" }],
  [
    { organization_id: organizationId, role: "owner" },
    { organization_id: "other-org", role: "admin" },
  ],
]) {
  test(`invalid membership rejected: ${JSON.stringify(memberships)}`, async () => {
    const f = fixture({
      rows: { organization_members: { data: memberships } },
    });
    await assert.rejects(f.run(), /Not authorized/);
    assert.equal(f.calls.includes("admin"), false);
    assertNoVerification(f);
  });
}

test("delivery lookup enforces organization and case scope", async () => {
  const f = fixture({
    rows: { collection_message_deliveries: { data: null } },
  });

  await assert.rejects(f.run(), /Delivery could not be found/);

  const query = f.queries.find(
    q => q.table === "collection_message_deliveries",
  );

  assert.deepEqual(query.filters, [
    ["id", deliveryId],
    ["organization_id", organizationId],
    ["case_id", caseId],
  ]);

  assertNoVerification(f);
});

test("recent delivery cannot access Gmail", async () => {
  const f = fixture({
    delivery: { requested_at: new Date().toISOString() },
  });

  await assert.rejects(f.run(), /verification=too_recent/);
  assertNoVerification(f);
});

test("already sent delivery does not access Gmail", async () => {
  const f = fixture({ delivery: { status: "sent" } });
  await assert.rejects(f.run(), /verification=already_verified/);
  assertNoVerification(f);
});

test("failed delivery cannot be reconciled", async () => {
  const f = fixture({ delivery: { status: "failed" } });
  await assert.rejects(f.run(), /not eligible for verification/);
  assertNoVerification(f);
});

test("mailbox lookup requires original connected read-enabled mailbox", async () => {
  const f = fixture({
    rows: { company_email_connections: { data: null } },
  });

  await assert.rejects(f.run(), /verification=mailbox_unavailable/);

  const query = f.queries.find(
    q => q.table === "company_email_connections",
  );

  assert.deepEqual(query.filters, [
    ["id", "connection-1"],
    ["organization_id", organizationId],
    ["provider", "google"],
    ["status", "connected"],
    ["gmail_read_enabled", true],
  ]);

  assertNoVerification(f);
});

test("different mailbox address blocks verification", async () => {
  const f = fixture({
    rows: {
      company_email_connections: {
        data: { id: "connection-1", email_address: "other@example.com" },
      },
    },
  });

  await assert.rejects(f.run(), /verification=mailbox_unavailable/);
  assertNoVerification(f);
});

test("missing original draft blocks verification", async () => {
  const f = fixture({
    rows: { collection_message_drafts: { data: null } },
  });

  await assert.rejects(f.run(), /Original message could not be retrieved/);
  assertNoVerification(f);
});

test("inconclusive Gmail verification never reconciles", async () => {
  const f = fixture({
    verification: { status: "unverified", reason: "message_not_found" },
  });

  await assert.rejects(f.run(), /verification=unconfirmed/);
  assertNoReconciliation(f);
});

for (const status of ["unknown", "sending"]) {
  test(`verified ${status} delivery reconciles exactly once`, async () => {
    const f = fixture({ delivery: { status } });

    await assert.rejects(f.run(), /verification=verified/);

    const checks = f.calls.filter(
      c => Array.isArray(c) && c[0] === "verify",
    );

    assert.equal(checks.length, 1);

    assert.deepEqual(JSON.parse(JSON.stringify(checks[0][1])), {
      deliveryId,
      connectionId: "connection-1",
      senderEmail: f.delivery.sender_email,
      recipientEmail: f.delivery.recipient_email,
      requestedAt: f.delivery.requested_at,
      subject: "Reminder",
      body: "Please review your invoice.",
    });

    const writes = f.calls.filter(
      c => Array.isArray(c) && c[0] === "rpc",
    );

    assert.equal(writes.length, 1);
    assert.equal(writes[0][1], "reconcile_verified_collection_delivery");

    assert.deepEqual(JSON.parse(JSON.stringify(writes[0][2])), {
      target_delivery_id: deliveryId,
      target_organization_id: organizationId,
      target_connection_id: "connection-1",
      target_gmail_message_id: f.evidence.messageId,
      target_gmail_thread_id: f.evidence.threadId,
      target_sent_at: f.evidence.sentAt,
    });
  });
}

test("database failure does not retry reconciliation", async () => {
  const f = fixture({
    rpcResult: { error: { message: "Database unavailable" } },
  });

  await assert.rejects(f.run(), /verification=recording_failed/);

  assert.equal(
    f.calls.filter(c => Array.isArray(c) && c[0] === "rpc").length,
    1,
  );
});

test("concurrently changed delivery reports unchanged", async () => {
  const f = fixture({ rpcResult: { data: false } });
  await assert.rejects(f.run(), /verification=unchanged/);
});
