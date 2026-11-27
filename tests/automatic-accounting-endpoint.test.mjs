import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";
import { timingSafeEqual } from "node:crypto";

const source = fs.readFileSync(
  "src/app/api/internal/automation/sync-accounting/route.ts",
  "utf8"
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

function fixture(options = {}) {
  const calls = [];
  const exports = {};

  const customers = options.customers ?? [
    { Id: "C1", DisplayName: "Synthetic Customer" },
  ];

  const invoices = options.invoices ?? [{
    Id: "I1",
    DocNumber: "TEST-1",
    CustomerRef: { value: "C1" },
    CurrencyRef: { value: "USD" },
    TotalAmt: 100,
    Balance: 100,
    DueDate: "2026-01-01",
  }];

  const admin = {
    async rpc(name, args) {
      calls.push(name);

      if (name === "claim_background_sync") {
        assert.equal(args.target_kind, "accounting");

        return {
          data: options.noConnection ? null : "connection-1",
          error: options.claimError ? {} : null,
        };
      }

      assert.equal(args.target_connection_id, "connection-1");

      if (name === "import_quickbooks_snapshot") {
        assert.equal(args.customer_rows, customers);
        assert.equal(args.invoice_rows, invoices);

        return {
          error: options.importError ? { code: "TEST" } : null,
        };
      }

      if (name === "enroll_overdue_collection_cases") {
        if (options.enrollmentThrows) {
          throw new Error("Synthetic enrollment failure");
        }

        return {
          data: options.enrollmentCount === undefined
            ? 1 : options.enrollmentCount,
          error: options.enrollmentError
            ? { code: "TEST" } : null,
        };
      }

      throw new Error(`Unexpected RPC: ${name}`);
    },

    from(table) {
      assert.equal(table, "accounting_connections");

      const filters = {};

      return {
        select() { return this; },

        eq(key, value) {
          filters[key] = value;
          return this;
        },

        async single() {
          assert.equal(filters.id, "connection-1");
          assert.equal(filters.provider, "quickbooks");
          assert.equal(filters.status, "connected");

          return {
            data: options.connectionError ? null : {
              id: "connection-1",
              external_company_id: "company-1",
            },
            error: options.connectionError ? {} : null,
          };
        },
      };
    },
  };

  const dependencies = {
    "node:crypto": { timingSafeEqual },

    "next/server": {
      NextResponse: {
        json(body, init = {}) {
          return {
            body,
            status: init.status ?? 200,
            headers: init.headers ?? {},
          };
        },
      },
    },

    "@supabase/supabase-js": {
      createClient() {
        calls.push("create-client");
        return admin;
      },
    },
  };

  const quickbooksMock = {
    async readQuickbooksRecords(id, company, kind) {
      assert.equal(id, "connection-1");
      assert.equal(company, "company-1");

      calls.push(`read:${kind}`);

      if (options.readError) {
        throw new Error("Synthetic read failure");
      }

      if (kind === "Customer") return customers;
      if (kind === "Invoice") return invoices;

      throw new Error(`Unexpected record type: ${kind}`);
    },
  };

  vm.runInNewContext(compiled, {
    exports,
    Buffer,
    console: { error() {} },
    process: {
      env: {
        CRON_SECRET: "test-secret",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.invalid",
        SUPABASE_SERVICE_ROLE_KEY:
          options.missingKey ? undefined : "mock-key",
      },
    },

    require(name) {
      if (dependencies[name]) return dependencies[name];

      if (name.startsWith("@/") && /quickbooks/i.test(name)) {
        return quickbooksMock;
      }

      throw new Error(`Unexpected dependency: ${name}`);
    },
  });

  return {
    calls,

    async run(method = "GET") {
      return exports[method]({
        headers: {
          get() {
            return options.unauthorized
              ? "Bearer wrong-secret"
              : "Bearer test-secret";
          },
        },
      });
    },
  };
}

test("unauthorized requests perform no database operations", async () => {
  const f = fixture({ unauthorized: true });
  assert.equal((await f.run()).status, 401);
  assert.equal(f.calls.length, 0);
});

test("missing credentials prevent worker execution", async () => {
  const f = fixture({ missingKey: true });
  assert.equal((await f.run()).status, 503);
  assert.equal(f.calls.length, 0);
});

for (const method of ["GET", "POST"]) {
  test(`${method}: successful import triggers enrollment once`, async () => {
    const f = fixture();
    const result = await f.run(method);

    assert.equal(result.status, 200);
    assert.equal(result.body.status, "synchronized");
    assert.equal(result.body.enrollment_status, "completed");
    assert.equal(result.body.cases_enrolled, 1);
    assert.equal(result.headers["Cache-Control"], "no-store");

    assert.deepEqual(f.calls, [
      "create-client",
      "claim_background_sync",
      "read:Customer",
      "read:Invoice",
      "import_quickbooks_snapshot",
      "enroll_overdue_collection_cases",
    ]);
  });
}

test("zero enrollments is a successful result", async () => {
  const f = fixture({ enrollmentCount: 0 });
  const result = await f.run();

  assert.equal(result.status, 200);
  assert.equal(result.body.enrollment_status, "completed");
  assert.equal(result.body.cases_enrolled, 0);
});

for (const [name, options, status] of [
  ["claim failure", { claimError: true }, 503],
  ["unavailable connection", { connectionError: true }, 409],
  ["QuickBooks read failure", { readError: true }, 502],
  ["empty snapshot", { invoices: [] }, 422],
  ["duplicate customers", {
    customers: [{ Id: "C1" }, { Id: "C1" }],
  }, 422],
  ["missing customer reference", {
    customers: [{ Id: "OTHER" }],
  }, 422],
  ["import failure", { importError: true }, 422],
]) {
  test(`${name} prevents enrollment`, async () => {
    const f = fixture(options);

    assert.equal((await f.run()).status, status);

    assert.ok(
      !f.calls.includes("enroll_overdue_collection_cases")
    );

    if (!options.importError) {
      assert.ok(
        !f.calls.includes("import_quickbooks_snapshot")
      );
    }
  });
}

test("no connection due performs no import or enrollment", async () => {
  const f = fixture({ noConnection: true });
  const result = await f.run();

  assert.equal(result.status, 200);
  assert.equal(result.body.status, "no_connections_due");

  assert.deepEqual(f.calls, [
    "create-client",
    "claim_background_sync",
  ]);
});

for (const [name, options] of [
  ["RPC error", { enrollmentError: true }],
  ["RPC exception", { enrollmentThrows: true }],
  ["invalid RPC result", { enrollmentCount: null }],
]) {
  test(`${name} preserves successful accounting result`, async () => {
    const f = fixture(options);
    const result = await f.run();

    assert.equal(result.status, 200);
    assert.equal(result.body.status, "synchronized");
    assert.equal(result.body.enrollment_status, "failed");
    assert.equal(result.body.cases_enrolled, null);

    assert.equal(
      f.calls.filter(c => c === "import_quickbooks_snapshot").length,
      1
    );

    assert.equal(
      f.calls.filter(c => c === "enroll_overdue_collection_cases").length,
      1
    );
  });
}
