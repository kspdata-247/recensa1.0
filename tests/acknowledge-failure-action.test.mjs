import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(
  "src/app/dashboard/follow-ups/[id]/acknowledge-failure-action.ts",
  "utf8",
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const caseId = "11111111-1111-4111-8111-111111111111";
const deliveryId = "22222222-2222-4222-8222-222222222222";
const organizationId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";

function fixture(options = {}) {
  const calls = [];
  const queries = [];
  const exports = {};

  const rows = {
    organization_members: {
      data: [{ organization_id: organizationId, role: "owner" }],
    },
    collection_message_deliveries: {
      data: { id: deliveryId },
    },
    ...options.rows,
  };

  const supabase = {
    auth: {
      async getUser() {
        calls.push(["auth"]);
        return options.unauthenticated
          ? { data: { user: null } }
          : { data: { user: { id: userId } } };
      },
    },

    from(table) {
      assert.ok(table in rows, `Unexpected table: ${table}`);

      const query = { table, filters: [] };
      queries.push(query);

      const builder = {
        select(value) {
          query.selection = value;
          return builder;
        },
        eq(key, value) {
          query.filters.push(["eq", key, value]);
          return builder;
        },
        is(key, value) {
          query.filters.push(["is", key, value]);
          return builder;
        },
        not(key, operator, value) {
          query.filters.push(["not", key, operator, value]);
          return builder;
        },
        limit(value) {
          query.limit = value;
          return builder;
        },
        async maybeSingle() {
          return rows[table];
        },
        then(resolve, reject) {
          return Promise.resolve(rows[table]).then(resolve, reject);
        },
      };

      return builder;
    },

    async rpc(name, args) {
      calls.push(["rpc", name, JSON.parse(JSON.stringify(args))]);
      return options.rpcResult ?? { data: true };
    },
  };

  const dependencies = {
    "@/lib/supabase/server": {
      async createClient() {
        calls.push(["client"]);
        return supabase;
      },
    },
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
  };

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
    run: () => exports.acknowledgeDeliveryFailure(form),
    calls,
    queries,
    writes: () => calls.filter(c => c[0] === "rpc"),
    revalidations: () => calls.filter(c => c[0] === "revalidate"),
  };
}

for (const field of ["caseId", "deliveryId"]) {
  test(`invalid ${field} prevents all operations`, async () => {
    const f = fixture({ [field]: "invalid" });
    await assert.rejects(f.run(), /Invalid delivery recovery request/);
    assert.equal(f.calls.length, 0);
  });
}

test("unauthenticated user cannot acknowledge failures", async () => {
  const f = fixture({ unauthenticated: true });
  await assert.rejects(f.run(), /REDIRECT:\/login/);
  assert.equal(f.writes().length, 0);
  assert.equal(f.queries.length, 0);
});

for (const memberships of [
  [],
  [{ organization_id: organizationId, role: "member" }],
  [
    { organization_id: organizationId, role: "owner" },
    { organization_id: "other-org", role: "admin" },
  ],
]) {
  test(`rejects invalid membership: ${JSON.stringify(memberships)}`, async () => {
    const f = fixture({
      rows: { organization_members: { data: memberships } },
    });

    await assert.rejects(f.run(), /Not authorized/);
    assert.equal(f.writes().length, 0);
    assert.equal(f.queries.length, 1);
  });
}

test("membership lookup failure blocks recovery", async () => {
  const f = fixture({
    rows: {
      organization_members: { data: null, error: { code: "TEST" } },
    },
  });

  await assert.rejects(f.run(), /Not authorized/);
  assert.equal(f.writes().length, 0);
});

test("delivery lookup enforces tenant, case and recovery eligibility", async () => {
  const f = fixture({
    rows: { collection_message_deliveries: { data: null } },
  });

  await assert.rejects(f.run(), /not eligible for recovery/);

  const query = f.queries.find(
    q => q.table === "collection_message_deliveries",
  );

  assert.deepEqual(query.filters, [
    ["eq", "id", deliveryId],
    ["eq", "organization_id", organizationId],
    ["eq", "case_id", caseId],
    ["eq", "origin", "automatic"],
    ["eq", "status", "failed"],
    ["eq", "error_code", "preparation_failed"],
    ["is", "gmail_message_id", null],
    ["is", "gmail_thread_id", null],
    ["not", "completed_at", "is", null],
  ]);

  assert.equal(f.writes().length, 0);
});

test("delivery lookup error prevents acknowledgement", async () => {
  const f = fixture({
    rows: {
      collection_message_deliveries: {
        data: null,
        error: { code: "TEST" },
      },
    },
  });

  await assert.rejects(f.run(), /not eligible for recovery/);
  assert.equal(f.writes().length, 0);
});

for (const role of ["owner", "admin"]) {
  test(`${role} can acknowledge exactly once`, async () => {
    const f = fixture({
      rows: {
        organization_members: {
          data: [{ organization_id: organizationId, role }],
        },
      },
    });

    await assert.rejects(
      f.run(),
      new RegExp(`REDIRECT:/dashboard/follow-ups/${caseId}#communication-desk$`),
    );

    assert.deepEqual(f.writes(), [
      [
        "rpc",
        "acknowledge_automatic_delivery_failure",
        {
          target_organization_id: organizationId,
          target_delivery_id: deliveryId,
        },
      ],
    ]);

    assert.deepEqual(f.revalidations(), [
      ["revalidate", "/dashboard"],
      ["revalidate", "/dashboard/follow-ups"],
      ["revalidate", `/dashboard/follow-ups/${caseId}`],
    ]);
  });
}

test("duplicate acknowledgement is handled idempotently", async () => {
  const f = fixture({ rpcResult: { data: false } });

  await assert.rejects(
    f.run(),
    new RegExp(`REDIRECT:/dashboard/follow-ups/${caseId}#communication-desk$`),
  );

  assert.equal(f.writes().length, 1);
  assert.equal(f.revalidations().length, 3);
});

for (const rpcResult of [
  { data: null, error: { code: "TEST" } },
  { data: null },
  { data: "unexpected" },
]) {
  test(`invalid RPC result fails safely: ${JSON.stringify(rpcResult)}`, async () => {
    const f = fixture({ rpcResult });

    await assert.rejects(f.run(), /verification=recording_failed/);
    assert.equal(f.writes().length, 1);
    assert.equal(f.revalidations().length, 0);
  });
}
